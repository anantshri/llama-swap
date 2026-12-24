package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/mostlygeek/llama-swap/internal/store"
)

// fleetHistoryRepository stores the fleet sampler's per-peer readings
// (issue #36 Tier 2): 1-minute samples for two days plus 15-minute rollups
// for thirty. Gauge columns are folded from the peer's latest performance
// tick; requests/http_errors are cumulative counters so rates come from
// deltas across the window's left edge.
type fleetHistoryRepository struct {
	db   *sql.DB
	read *sql.DB
}

var _ store.FleetHistoryRepository = (*fleetHistoryRepository)(nil)

const (
	fleetRawBucket    = int64(60)
	fleetRollupBucket = int64(900)
)

func (r *fleetHistoryRepository) InsertSample(ctx context.Context, sample store.FleetSample) error {
	ts := sample.Timestamp.UTC().Truncate(time.Minute).Unix()
	live := 0
	if sample.Live {
		live = 1
	}

	// A retry of the same (peer, minute) replaces the raw row and must not
	// fold into its rollup bucket again: the bucket counts minutes, not
	// probes, so a double fold would skew averages and inflate samples.
	// (The bucket keeps the minute's first reading; the raw row holds the
	// latest — a bounded one-minute skew on probe retries.)
	var exists int
	retryErr := r.db.QueryRowContext(ctx,
		`SELECT 1 FROM fleet_history WHERE peer_id = ? AND ts = ?`,
		sample.PeerID, ts).Scan(&exists)
	if retryErr != nil && retryErr != sql.ErrNoRows {
		return fmt.Errorf("check fleet sample: %w", retryErr)
	}
	isRetry := retryErr == nil

	if _, err := r.db.ExecContext(ctx, `
		INSERT INTO fleet_history (
			peer_id, ts, live, temp_c, gpu_util, mem_used, mem_total,
			vram_used, vram_total, decode_tps, disk_free, disk_total,
			requests, http_errors
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (peer_id, ts) DO UPDATE SET
			live = excluded.live, temp_c = excluded.temp_c, gpu_util = excluded.gpu_util,
			mem_used = excluded.mem_used, mem_total = excluded.mem_total,
			vram_used = excluded.vram_used, vram_total = excluded.vram_total,
			decode_tps = excluded.decode_tps, disk_free = excluded.disk_free,
			disk_total = excluded.disk_total, requests = excluded.requests,
			http_errors = excluded.http_errors`,
		sample.PeerID, ts, live, sample.TempC, sample.GPUUtil,
		sample.MemUsed, sample.MemTotal, sample.VRAMUsed, sample.VRAMTotal,
		sample.DecodeTPS, sample.DiskFree, sample.DiskTotal,
		sample.Requests, sample.HTTPErrors,
	); err != nil {
		return fmt.Errorf("insert fleet sample: %w", err)
	}
	if isRetry {
		return nil
	}

	// Fold into the 15-minute bucket. Dead samples contribute to the dead
	// count only: diluting live averages with zeros would fake a fleet-wide
	// outage, and -1 sentinel counters leave the bucket's last values alone
	// (a downed peer's counters do not advance, and reading 0s would reset
	// the rate math).
	var gaugeSums, counters string
	var args []any
	if sample.Live {
		gaugeSums = `, sum_temp = sum_temp + excluded.sum_temp, max_temp = MAX(max_temp, excluded.max_temp),
			sum_util = sum_util + excluded.sum_util,
			sum_mem_used = sum_mem_used + excluded.sum_mem_used, sum_mem_total = sum_mem_total + excluded.sum_mem_total,
			sum_vram_used = sum_vram_used + excluded.sum_vram_used, sum_vram_total = sum_vram_total + excluded.sum_vram_total,
			sum_decode = sum_decode + excluded.sum_decode,
			disk_free = excluded.disk_free, disk_total = excluded.disk_total,
			last_requests = excluded.last_requests, last_errors = excluded.last_errors`
		counters = `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`
		args = []any{sample.TempC, sample.TempC, sample.GPUUtil,
			sample.MemUsed, sample.MemTotal, sample.VRAMUsed, sample.VRAMTotal,
			sample.DecodeTPS, sample.DiskFree, sample.DiskTotal,
			sample.Requests, sample.HTTPErrors}
	} else {
		// Dead samples must not dilute live averages with zeros, so the
		// gauge sums stay out of the upsert; the insert literals below are
		// zeros because the read path divides by live samples only. The
		// -1 counters are a keep-current sentinel for the upsert.
		gaugeSums = `, last_requests = fleet_history_15m.last_requests, last_errors = fleet_history_15m.last_errors`
		counters = `0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, -1`
	}
	// #nosec G202 -- values are bound via ? placeholders; the concatenated
	// text is a literal column list chosen by the sample's liveness
	q := `
		INSERT INTO fleet_history_15m (
			peer_id, ts, samples, dead, sum_temp, max_temp, sum_util,
			sum_mem_used, sum_mem_total, sum_vram_used, sum_vram_total, sum_decode,
			disk_free, disk_total, last_requests, last_errors
		) VALUES (?, ?, 1, ?, ` + counters + `)
		ON CONFLICT (peer_id, ts) DO UPDATE SET
			samples = samples + 1,
			dead = dead + excluded.dead` + gaugeSums
	upsertArgs := append([]any{sample.PeerID, ts / fleetRollupBucket * fleetRollupBucket, 1 - live}, args...)
	if _, err := r.db.ExecContext(ctx, q, upsertArgs...); err != nil {
		return fmt.Errorf("upsert fleet rollup: %w", err)
	}
	return nil
}

func (r *fleetHistoryRepository) History(ctx context.Context, query store.FleetHistoryQuery) (store.FleetHistoryResult, error) {
	bucket := fleetRawBucket
	table := "fleet_history"
	projection := `
		SELECT peer_id, ts, live, temp_c, temp_c AS max_temp, gpu_util,
		       mem_used, mem_total, vram_used, vram_total, decode_tps,
		       disk_free, disk_total, requests, http_errors,
		       1 AS samples, 1 - live AS dead
		FROM fleet_history`
	if query.Tier == "rollup" {
		bucket = fleetRollupBucket
		table = "fleet_history_15m"
		// Roll the stored sums into the same shape the raw tier scans:
		// averages divide by the live samples only, so dead probes do not
		// dilute the gauges toward zero.
		liveN := "CASE WHEN samples > dead THEN samples - dead ELSE 0 END"
		projection = `
		SELECT peer_id, ts,
		       CASE WHEN dead < samples THEN 1 ELSE 0 END AS live,
		       CASE WHEN samples > dead THEN sum_temp / (` + liveN + `) ELSE 0 END AS temp_c,
		       max_temp,
		       CASE WHEN samples > dead THEN sum_util / (` + liveN + `) ELSE 0 END AS gpu_util,
		       CASE WHEN samples > dead THEN sum_mem_used / (` + liveN + `) ELSE 0 END AS mem_used,
		       CASE WHEN samples > dead THEN sum_mem_total / (` + liveN + `) ELSE 0 END AS mem_total,
		       CASE WHEN samples > dead THEN sum_vram_used / (` + liveN + `) ELSE 0 END AS vram_used,
		       CASE WHEN samples > dead THEN sum_vram_total / (` + liveN + `) ELSE 0 END AS vram_total,
		       CASE WHEN samples > dead THEN sum_decode / (` + liveN + `) ELSE 0 END AS decode_tps,
		       disk_free, disk_total, last_requests AS requests, last_errors AS http_errors,
		       samples, dead
		FROM fleet_history_15m`
	} else if query.Tier != "" && query.Tier != "raw" {
		return store.FleetHistoryResult{}, fmt.Errorf("unknown fleet history tier %q", query.Tier)
	}
	if query.End.Before(query.Start) {
		return store.FleetHistoryResult{}, fmt.Errorf("fleet history end before start")
	}

	start, end := query.Start.UTC().Unix(), query.End.UTC().Unix()
	// One counter baseline per peer from just before the window, so the
	// window's first point already has a real delta instead of a fake 0.
	counterCols := "requests, http_errors"
	if query.Tier == "rollup" {
		counterCols = "last_requests, last_errors"
	}
	baseline := map[string][3]int64{} // peer -> [ts, requests, errors]
	baseRows, err := r.read.QueryContext(ctx, `
		SELECT peer_id, MAX(ts), `+counterCols+` FROM `+table+`
		WHERE ts < ? GROUP BY peer_id`, start)
	if err != nil {
		return store.FleetHistoryResult{}, fmt.Errorf("fleet history baseline: %w", err)
	}
	for baseRows.Next() {
		var peer string
		var ts, requests, errors int64
		if err := baseRows.Scan(&peer, &ts, &requests, &errors); err != nil {
			_ = baseRows.Close()
			return store.FleetHistoryResult{}, fmt.Errorf("scan fleet history baseline: %w", err)
		}
		baseline[peer] = [3]int64{ts, requests, errors}
	}
	if err := baseRows.Err(); err != nil {
		_ = baseRows.Close()
		return store.FleetHistoryResult{}, fmt.Errorf("fleet history baseline: %w", err)
	}
	_ = baseRows.Close()

	// #nosec G202 -- values are bound via ? placeholders; the concatenated
	// text is a whitelist-chosen table/projection
	q := projection + ` WHERE ts >= ? AND ts <= ? ORDER BY peer_id, ts`
	rows, err := r.read.QueryContext(ctx, q, start, end)
	if err != nil {
		return store.FleetHistoryResult{}, fmt.Errorf("fleet history: %w", err)
	}
	defer rows.Close()

	result := store.FleetHistoryResult{
		Start:         query.Start.UTC(),
		End:           query.End.UTC(),
		BucketSeconds: bucket,
		Peers:         []store.FleetPeerHistory{},
	}
	var (
		current                                *store.FleetPeerHistory
		peer                                   string
		ts                                     int64
		live                                   int
		temp, maxTemp, util, memUsed, memTotal float64
		vramUsed, vramTotal, decode            float64
		diskFree, diskTotal                    float64
		requests, errors                       int64
		samples, dead                          int64
	)
	prev := [3]int64{} // previous sample's [ts, requests, errors] for rate math
	flush := func() {
		if current != nil {
			result.Peers = append(result.Peers, *current)
			current = nil
		}
	}
	for rows.Next() {
		if err := rows.Scan(&peer, &ts, &live, &temp, &maxTemp, &util,
			&memUsed, &memTotal, &vramUsed, &vramTotal, &decode,
			&diskFree, &diskTotal, &requests, &errors, &samples, &dead); err != nil {
			return store.FleetHistoryResult{}, fmt.Errorf("scan fleet history: %w", err)
		}
		if current == nil || current.PeerID != peer {
			flush()
			current = &store.FleetPeerHistory{PeerID: peer, Samples: []store.FleetHistoryPoint{}}
			// Without a baseline row (peer's first sample ever) the first
			// point has no previous counter to diff against: its rates are
			// 0 and the next point rates against this one.
			var ok bool
			if prev, ok = baseline[peer]; !ok {
				prev = [3]int64{ts, requests, errors}
			}
		}
		// Per-minute counter deltas, clamped at zero because a peer
		// restart resets its counters and would otherwise plot negative
		// traffic. A row with -1 counters (dead or partial probe) has no
		// known delta: its rates are 0 and it does not become the next
		// row's baseline, so the next live round diffs against the last
		// known-good counters across the whole outage gap instead of
		// spiking to the peer's lifetime count. Deltas span the actual
		// gap, so an hour of downtime yields the true hourly-average
		// rate, not a spike.
		gapMin := (ts - prev[0]) / 60
		if gapMin < 1 {
			gapMin = 1
		}
		valid := requests >= 0 && errors >= 0
		var reqDelta, errDelta int64
		if valid && prev[1] >= 0 && prev[2] >= 0 {
			reqDelta = max(requests-prev[1], 0)
			errDelta = max(errors-prev[2], 0)
		}
		point := store.FleetHistoryPoint{
			TS:        time.Unix(ts, 0).UTC(),
			Live:      live == 1,
			TempC:     temp,
			GPUUtil:   util,
			DecodeTPS: decode,
			DiskFree:  diskFree,
			DiskTotal: diskTotal,
			MaxTempC:  maxTemp,
			Samples:   int(samples),
			ReqPerMin: float64(reqDelta) / float64(gapMin),
			ErrPerMin: float64(errDelta) / float64(gapMin),
		}
		if memTotal > 0 {
			point.MemPct = memUsed / memTotal * 100
		}
		if vramTotal > 0 {
			point.VRAMPct = vramUsed / vramTotal * 100
		}
		current.Samples = append(current.Samples, point)
		if valid {
			prev = [3]int64{ts, requests, errors}
		}
	}
	if err := rows.Err(); err != nil {
		return store.FleetHistoryResult{}, fmt.Errorf("fleet history rows: %w", err)
	}
	flush()
	return result, nil
}

func (r *fleetHistoryRepository) Prune(ctx context.Context, rawBefore, rollupBefore time.Time) error {
	if _, err := r.db.ExecContext(ctx, `DELETE FROM fleet_history WHERE ts < ?`, rawBefore.UTC().Unix()); err != nil {
		return fmt.Errorf("prune fleet history: %w", err)
	}
	if _, err := r.db.ExecContext(ctx, `DELETE FROM fleet_history_15m WHERE ts < ?`, rollupBefore.UTC().Unix()); err != nil {
		return fmt.Errorf("prune fleet history rollup: %w", err)
	}
	return nil
}
