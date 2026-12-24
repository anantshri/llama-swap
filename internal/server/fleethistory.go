package server

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/mostlygeek/llama-swap/internal/store"
	"github.com/mostlygeek/llama-swap/internal/swaputil"
	"github.com/tidwall/gjson"
)

// Fleet history (issue #36 Tier 2): a background sampler stores one reading
// per peer per minute — latest performance tick folded into fleet gauges
// plus cumulative request counters — so the fleet page can chart 1h–30d
// ranges even when no dashboard is open. Two tiers in the store: raw
// 1-minute samples kept two days, 15-minute rollups kept thirty.

const (
	// fleetSampleInterval matches the raw tier's 1-minute resolution.
	fleetSampleInterval = time.Minute
)

// startFleetHistorySampler launches the background sampler. It stops when
// the Server shuts down (hot config reloads recreate the Server, so a
// reload re-binds the sampler to the new peer list). The first sample
// lands after one interval: an empty chart fills in minute by minute.
func (s *Server) startFleetHistorySampler() {
	go func() {
		ticker := time.NewTicker(fleetSampleInterval)
		defer ticker.Stop()
		for {
			select {
			case <-s.shutdownCtx.Done():
				return
			case <-ticker.C:
				// The round runs inline in this goroutine, so rounds can
				// never stack; a round that outlives its interval simply
				// delays the next one (time.Ticker drops the skipped
				// ticks).
				s.fleetHistoryRound(s.shutdownCtx)
			}
		}
	}()
}

// fleetHistoryRound probes every configured peer once and stores the
// readings. Probes are bounded like the fleet page's rounds; insert
// failures are logged per peer and never abort the round.
func (s *Server) fleetHistoryRound(ctx context.Context) {
	peerIDs := make([]string, 0, len(s.cfg.Peers))
	for id := range s.cfg.Peers {
		peerIDs = append(peerIDs, id)
	}
	if len(peerIDs) == 0 {
		return
	}
	sort.Strings(peerIDs)

	samples := make([]store.FleetSample, len(peerIDs))
	sem := make(chan struct{}, fleetMaxConcurrent)
	var wg sync.WaitGroup
	for i, id := range peerIDs {
		wg.Add(1)
		go func(idx int, peerID string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			samples[idx] = s.fleetSamplePeer(ctx, peerID)
		}(i, id)
	}
	wg.Wait()

	failed := 0
	for _, sample := range samples {
		if err := s.store.FleetHistory().InsertSample(ctx, sample); err != nil {
			failed++
			if failed == 1 {
				s.logs.ProxyLogs.Warnf("fleet history: storing sample: %v", err)
			}
		}
	}
	if err := s.store.FleetHistory().Prune(ctx,
		time.Now().Add(-store.FleetRawRetention),
		time.Now().Add(-store.FleetRollupRetention)); err != nil {
		s.logs.ProxyLogs.Warnf("fleet history: prune: %v", err)
	}
}

// fleetSamplePeer probes one peer's control plane and folds the latest
// readings into a sample. A peer that answers neither endpoint stores as
// dead: a downtime band in the charts, not a zero-load reading. Counter
// sentinels: -1 means "unknown this round" — storing 0 would make the
// next live round's delta spike to the peer's whole lifetime count.
func (s *Server) fleetSamplePeer(ctx context.Context, peerID string) store.FleetSample {
	// Counters start at the "unknown" sentinel: without it, a dead or
	// partial round would store 0 and the next live round's delta would
	// spike to the peer's entire lifetime counter.
	sample := store.FleetSample{PeerID: peerID, Timestamp: time.Now().UTC(), Requests: -1, HTTPErrors: -1}

	peerCfg, ok := s.cfg.Peers[peerID]
	if !ok || peerCfg.ProxyURL == nil {
		return sample
	}

	if stats, err := s.fleetGetJSON(ctx, peerCfg, *peerCfg.ProxyURL, "api/metrics/stats", fleetStatsTimeout); err == nil && stats != nil {
		sample.Live = true
		sample.Requests = stats.Get("total_requests").Int()
		sample.HTTPErrors = stats.Get("total_http_errors").Int()
		// The peer's mean decode speed over the models that report one —
		// the same fold the fleet page's card shows.
		var sum float64
		var n int
		for _, m := range stats.Get("models").Array() {
			v := m.Get("avg_gen_speed").Float()
			if v <= 0 {
				v = m.Get("tokens_per_second").Float()
			}
			if v > 0 {
				sum += v
				n++
			}
		}
		if n > 0 {
			sample.DecodeTPS = sum / float64(n)
		}
	}
	if perf, err := s.fleetGetJSON(ctx, peerCfg, *peerCfg.ProxyURL, "api/performance", fleetStatsTimeout); err == nil && perf != nil {
		sample.Live = true
		foldLatestTick(perf, &sample)
	}
	return sample
}

// foldLatestTick copies the newest sys_stats and gpu_stats tick of a peer's
// performance payload into the sample. Memory and disk sum across entries
// of the tick (matching the UI's perfSeries folding); temps average over
// the GPUs that report one, since 0 °C serializes for unreported temps.
func foldLatestTick(perf *gjson.Result, sample *store.FleetSample) {
	if sys := perf.Get("sys_stats").Array(); len(sys) > 0 {
		last := sys[len(sys)-1]
		sample.MemUsed = last.Get("mem_used_mb").Float()
		sample.MemTotal = last.Get("mem_total_mb").Float()
		sample.DiskFree = last.Get("disk_free_mb").Float()
		sample.DiskTotal = last.Get("disk_total_mb").Float()
	}
	gpus := perf.Get("gpu_stats").Array()
	if len(gpus) == 0 {
		return
	}
	// gpu_stats is one snapshot per GPU per tick: fold everything sharing
	// the last tick's timestamp.
	lastTS := gpus[len(gpus)-1].Get("timestamp").String()
	var utilSum, tempSum, memUsed, memTotal float64
	var utilN, tempN int
	for _, g := range gpus {
		if g.Get("timestamp").String() != lastTS {
			continue
		}
		utilSum += g.Get("gpu_util_pct").Float()
		utilN++
		memUsed += g.Get("mem_used_mb").Float()
		memTotal += g.Get("mem_total_mb").Float()
		if t := g.Get("temp_c").Float(); t > 0 {
			tempSum += t
			tempN++
		}
	}
	if utilN > 0 {
		sample.GPUUtil = utilSum / float64(utilN)
	}
	if tempN > 0 {
		sample.TempC = tempSum / float64(tempN)
	}
	sample.VRAMUsed = memUsed
	sample.VRAMTotal = memTotal
}

// fleetHistoryWindows maps the ?window= param to a span and storage tier.
// Short windows read the 1-minute samples; the week and month read the
// 15-minute rollups.
var fleetHistoryWindows = map[string]struct {
	span time.Duration
	tier string
}{
	"1h":  {time.Hour, "raw"},
	"6h":  {6 * time.Hour, "raw"},
	"24h": {24 * time.Hour, "raw"},
	"7d":  {7 * 24 * time.Hour, "rollup"},
	"30d": {30 * 24 * time.Hour, "rollup"},
}

// handleAPIFleetHistory serves the fleet sampler's stored readings for one
// window: per-peer points with gauges, counter deltas (req/min, err/min)
// and a live flag per point.
func (s *Server) handleAPIFleetHistory(w http.ResponseWriter, r *http.Request) {
	wspec, ok := fleetHistoryWindows[r.URL.Query().Get("window")]
	if !ok {
		swaputil.SendResponse(w, r, http.StatusBadRequest, "window must be 1h, 6h, 24h, 7d, or 30d")
		return
	}
	end := time.Now().Truncate(time.Second)
	result, err := s.store.FleetHistory().History(r.Context(), store.FleetHistoryQuery{
		Start: end.Add(-wspec.span),
		End:   end,
		Tier:  wspec.tier,
	})
	if err != nil {
		swaputil.SendResponse(w, r, http.StatusInternalServerError, "failed to get fleet history")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}
