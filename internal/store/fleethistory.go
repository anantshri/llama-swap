package store

import (
	"context"
	"time"
)

// FleetSample is one probe round's reading for a peer (issue #36 Tier 2):
// the latest performance tick folded into fleet-level gauges plus the
// peer's cumulative request counters for rate math. Zero-value gauges mean
// "not reported by this peer" (same sentinel convention as the fleet
// page's perfSeries folding).
type FleetSample struct {
	PeerID     string
	Timestamp  time.Time // truncated to the minute by the repository
	Live       bool      // false when the probe failed; gauges are then unset
	TempC      float64   // avg over GPUs that report a temp; 0 = none
	GPUUtil    float64   // avg GPU utilization %
	MemUsed    float64   // MB
	MemTotal   float64   // MB
	VRAMUsed   float64   // MB
	VRAMTotal  float64   // MB
	DecodeTPS  float64   // peer's mean reported decode speed; 0 = none
	DiskFree   float64   // MB
	DiskTotal  float64   // MB
	Requests   int64     // cumulative counter
	HTTPErrors int64     // cumulative counter
}

// FleetHistoryQuery selects one window of fleet history. Tier selects the
// storage tier: "" or "raw" reads 1-minute samples, "rollup" reads 15-minute
// buckets.
type FleetHistoryQuery struct {
	Start time.Time
	End   time.Time
	Tier  string
}

// FleetHistoryPoint is one plotted value for a peer. Gauge percentages are
// precomputed (used/total; 0 when the peer reports no total). ReqPerMin and
// ErrPerMin are counter deltas against the previous sample — including
// across the window's left edge, so the first point has a real rate.
type FleetHistoryPoint struct {
	TS        time.Time `json:"ts"`
	Live      bool      `json:"live"`
	TempC     float64   `json:"temp_c"`
	GPUUtil   float64   `json:"gpu_util"`
	MemPct    float64   `json:"mem_pct"`
	VRAMPct   float64   `json:"vram_pct"`
	DecodeTPS float64   `json:"decode_tps"`
	DiskFree  float64   `json:"disk_free"`
	DiskTotal float64   `json:"disk_total"`
	MaxTempC  float64   `json:"max_temp_c,omitempty"` // rollup tier only
	Samples   int       `json:"samples"`              // rollup tier: buckets merged
	ReqPerMin float64   `json:"req_per_min"`
	ErrPerMin float64   `json:"err_per_min"`
}

// FleetPeerHistory is one peer's series within the queried window.
type FleetPeerHistory struct {
	PeerID  string              `json:"id"`
	Samples []FleetHistoryPoint `json:"samples"`
}

// FleetHistoryResult is the /api/fleet/history payload body.
type FleetHistoryResult struct {
	Start         time.Time          `json:"start"`
	End           time.Time          `json:"end"`
	BucketSeconds int64              `json:"bucket_seconds"`
	Peers         []FleetPeerHistory `json:"peers"`
}

// FleetHistoryRepository persists the fleet sampler's per-peer readings
// (issue #36 Tier 2). Two tiers: 1-minute samples kept for two days, and
// 15-minute rollups kept for thirty.
type FleetHistoryRepository interface {
	// InsertSample stores one reading and folds it into its 15-minute
	// rollup bucket. The timestamp is truncated to the minute; re-inserting
	// the same (peer, minute) replaces the raw row and leaves the rollup
	// fold alone — the bucket counts minutes, not probes.
	InsertSample(ctx context.Context, sample FleetSample) error

	// History returns each peer's points within [Start, End]. The tier
	// picks the table and bucket width (60s raw, 900s rollup).
	History(ctx context.Context, query FleetHistoryQuery) (FleetHistoryResult, error)

	// Prune deletes raw samples older than rawBefore and rollup buckets
	// older than rollupBefore.
	Prune(ctx context.Context, rawBefore, rollupBefore time.Time) error
}

// Retention bounds of the two tiers. The fleet sampler prunes with these
// on every round.
const (
	FleetRawRetention    = 48 * time.Hour
	FleetRollupRetention = 30 * 24 * time.Hour
)
