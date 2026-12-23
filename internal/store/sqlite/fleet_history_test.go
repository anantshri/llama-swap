package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/mostlygeek/llama-swap/internal/store"
)

// TestStore_FleetHistoryTiers covers the sampler store's two tiers: raw
// 1-minute rows with per-minute counter rates, 15-minute rollups that keep
// dead probes out of the averages, and retention pruning.
func TestStore_FleetHistoryTiers(t *testing.T) {
	ctx := context.Background()
	st, err := New("", "")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	fh := st.FleetHistory()

	sample := func(at time.Time, requests int64, temp float64, live bool) store.FleetSample {
		return store.FleetSample{
			PeerID:     "box-a",
			Timestamp:  at,
			Live:       live,
			TempC:      temp,
			GPUUtil:    40,
			MemUsed:    4096,
			MemTotal:   16384,
			VRAMUsed:   4096,
			VRAMTotal:  8192,
			DecodeTPS:  25,
			Requests:   requests,
			HTTPErrors: requests / 10,
		}
	}
	base := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)

	// Baseline before the window: counters 0. Two in-window minutes plus a
	// dead probe (gauges must not dilute) and a duplicate insert for the
	// same minute (a probe retry) that must replace, not duplicate.
	if err := fh.InsertSample(ctx, sample(base.Add(-15*time.Minute), 0, 50, true)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, sample(base.Add(5*time.Minute), 100, 60, true)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, sample(base.Add(5*time.Minute), 110, 90, true)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, sample(base.Add(6*time.Minute), 160, 90, true)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, store.FleetSample{PeerID: "box-a", Timestamp: base.Add(7 * time.Minute), Live: false}); err != nil {
		t.Fatal(err)
	}

	// ── raw tier ──
	raw, err := fh.History(ctx, store.FleetHistoryQuery{
		Start: base, End: base.Add(time.Hour), Tier: "raw",
	})
	if err != nil {
		t.Fatal(err)
	}
	if raw.BucketSeconds != 60 || len(raw.Peers) != 1 {
		t.Fatalf("raw = %+v", raw)
	}
	points := raw.Peers[0].Samples
	if len(points) != 3 {
		t.Fatalf("raw points = %d, want 3 (duplicate minute replaced)", len(points))
	}
	first := points[0]
	if !first.Live || first.TempC != 90 || first.GPUUtil != 40 {
		t.Fatalf("first point = %+v, want the replaced minute's values", first)
	}
	if first.MemPct != 25 || first.VRAMPct != 50 {
		t.Fatalf("memory pct = %v/%v, want 25/50", first.MemPct, first.VRAMPct)
	}
	// baseline (15 min earlier, counters 0) -> 110 requests over 20 min
	if first.ReqPerMin != 5.5 || first.ErrPerMin != 0.55 {
		t.Fatalf("first rates = %v/%v per min, want 5.5/0.55", first.ReqPerMin, first.ErrPerMin)
	}
	// 10:07 is a dead probe: live=false, gauges 0, counters unchanged so
	// the rate stays 0
	dead := points[2]
	if dead.Live || dead.GPUUtil != 0 || dead.ReqPerMin != 0 {
		t.Fatalf("dead point = %+v", dead)
	}
	last := points[1]
	if last.TS != base.Add(6*time.Minute) || last.TempC != 90 {
		t.Fatalf("last point = %+v", last)
	}
	// 10:05(110) -> 10:06(160): 50 requests and 5 errors over 1 min
	if last.ReqPerMin != 50 || last.ErrPerMin != 5 {
		t.Fatalf("last rates = %v/%v, want 50/5", last.ReqPerMin, last.ErrPerMin)
	}

	// ── rollup tier ──
	roll, err := fh.History(ctx, store.FleetHistoryQuery{
		Start: base, End: base.Add(24 * time.Hour), Tier: "rollup",
	})
	if err != nil {
		t.Fatal(err)
	}
	if roll.BucketSeconds != 900 || len(roll.Peers) != 1 {
		t.Fatalf("rollup = %+v", roll)
	}
	buckets := roll.Peers[0].Samples
	if len(buckets) != 1 {
		t.Fatalf("rollup buckets = %d, want 1", len(buckets))
	}
	b := buckets[0]
	// The bucket counts minutes, not probes: two inserts for 10:05 fold
	// once (the first probe's reading), so the bucket holds 10:05, 10:06
	// (live) and the 10:07 dead probe — samples 3, dead 1, averages over
	// the 2 live folds. The raw row holds the retried minute's latest
	// values; the bucket keeps its first — bounded, one-minute skew.
	if b.Samples != 3 || b.MaxTempC != 90 || b.TempC != 75 {
		t.Fatalf("rollup bucket = %+v, want samples 3, max 90, avg 75 over the 2 live folds", b)
	}
	if b.MemPct != 25 || b.VRAMPct != 50 {
		t.Fatalf("rollup pct = %v/%v, want 25/50", b.MemPct, b.VRAMPct)
	}
	// counters: the bucket's last live value (160) minus the baseline
	// bucket's 0, over the 15 minutes between bucket starts
	if b.ReqPerMin != 160/15.0 {
		t.Fatalf("rollup req/min = %v, want %v", b.ReqPerMin, 160/15.0)
	}
	if b.ErrPerMin != 16/15.0 {
		t.Fatalf("rollup err/min = %v, want %v", b.ErrPerMin, 16/15.0)
	}

	// ── outage recovery: a dead round must not poison the next live one ──
	// live(1000) -> dead(sentinel -1) -> live(1005): the dead row must not
	// diff to zero, and the recovery must span the whole gap (2 min) — not
	// spike to 1005.
	outage := func(at time.Time, requests int64, live bool) store.FleetSample {
		s := sample(at, requests, 10, live)
		s.PeerID = "box-b"
		return s
	}
	if err := fh.InsertSample(ctx, outage(base.Add(30*time.Minute), 1000, true)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, outage(base.Add(31*time.Minute), -1, false)); err != nil {
		t.Fatal(err)
	}
	if err := fh.InsertSample(ctx, outage(base.Add(32*time.Minute), 1005, true)); err != nil {
		t.Fatal(err)
	}
	out, err := fh.History(ctx, store.FleetHistoryQuery{
		Start: base.Add(30 * time.Minute), End: base.Add(33 * time.Minute), Tier: "raw",
	})
	if err != nil {
		t.Fatal(err)
	}
	ob := out.Peers[0].Samples
	if len(ob) != 3 {
		t.Fatalf("outage points = %d, want 3", len(ob))
	}
	if ob[1].Live || ob[1].ReqPerMin != 0 || ob[1].ErrPerMin != 0 {
		t.Fatalf("dead point during outage = %+v", ob[1])
	}
	// 1000 -> 1005 across the 2-minute span from the last live round;
	// errors stayed 100 -> 100 so their rate is 0
	if ob[2].ReqPerMin != 2.5 || ob[2].ErrPerMin != 0 {
		t.Fatalf("recovery rates = %v/%v, want 2.5/0 (no lifetime-count spike)", ob[2].ReqPerMin, ob[2].ErrPerMin)
	}

	// ── tier + range validation ──
	if _, err := fh.History(ctx, store.FleetHistoryQuery{Tier: "nope"}); err == nil {
		t.Fatal("unknown tier accepted")
	}
	if _, err := fh.History(ctx, store.FleetHistoryQuery{Start: base.Add(time.Hour), End: base, Tier: "raw"}); err == nil {
		t.Fatal("end before start accepted")
	}

	// ── pruning ──
	old := store.FleetSample{PeerID: "box-a", Timestamp: base.Add(-72 * time.Hour), Live: true, TempC: 1}
	if err := fh.InsertSample(ctx, old); err != nil {
		t.Fatal(err)
	}
	veryOld := store.FleetSample{PeerID: "box-a", Timestamp: base.Add(-40 * 24 * time.Hour), Live: true, TempC: 1}
	if err := fh.InsertSample(ctx, veryOld); err != nil {
		t.Fatal(err)
	}
	if err := fh.Prune(ctx, base.Add(-store.FleetRawRetention), base.Add(-store.FleetRollupRetention)); err != nil {
		t.Fatal(err)
	}
	after, err := fh.History(ctx, store.FleetHistoryQuery{
		Start: base.Add(-72 * time.Hour), End: base.Add(24 * time.Hour), Tier: "raw",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range after.Peers {
		for _, pt := range p.Samples {
			if pt.TS.Before(base.Add(-store.FleetRawRetention)) {
				t.Fatalf("raw sample older than retention survived: %v", pt.TS)
			}
		}
	}
	rollAfter, err := fh.History(ctx, store.FleetHistoryQuery{
		Start: base.Add(-40 * 24 * time.Hour), End: base.Add(24 * time.Hour), Tier: "rollup",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range rollAfter.Peers {
		for _, pt := range p.Samples {
			if pt.TS.Before(base.Add(-store.FleetRollupRetention)) {
				t.Fatalf("rollup older than retention survived: %v", pt.TS)
			}
		}
	}
}
