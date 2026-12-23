-- +goose Up
-- Fleet sampler history (issue #36 Tier 2). Two tiers: 1-minute samples for
-- two days, and 15-minute rollups for thirty. Gauge columns are fleet-level
-- foldings of the peer's latest performance tick (avg GPU temp over GPUs
-- that report one, summed memory across GPUs); requests/http_errors are the
-- peer's cumulative counters so rates come from deltas. live=0 marks a
-- failed probe: a downtime band, not a missing reading.
CREATE TABLE fleet_history (
    peer_id     TEXT    NOT NULL,
    ts          INTEGER NOT NULL,
    live        INTEGER NOT NULL,
    temp_c      REAL    NOT NULL DEFAULT 0,
    gpu_util    REAL    NOT NULL DEFAULT 0,
    mem_used    REAL    NOT NULL DEFAULT 0,
    mem_total   REAL    NOT NULL DEFAULT 0,
    vram_used   REAL    NOT NULL DEFAULT 0,
    vram_total  REAL    NOT NULL DEFAULT 0,
    decode_tps  REAL    NOT NULL DEFAULT 0,
    disk_free   REAL    NOT NULL DEFAULT 0,
    disk_total  REAL    NOT NULL DEFAULT 0,
    requests    INTEGER NOT NULL DEFAULT 0,
    http_errors INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (peer_id, ts)
);

-- Window scans read a time range across peers, so ts leads the index.
CREATE INDEX idx_fleet_history_ts ON fleet_history (ts);

-- 15-minute rollups: gauge sums + sample count (avg computed at read time,
-- exact and upsert-friendly), max temp for hotspot tracking, and the last
-- counter values (monotonic, so last = the bucket's end value).
CREATE TABLE fleet_history_15m (
    peer_id       TEXT    NOT NULL,
    ts            INTEGER NOT NULL,
    samples       INTEGER NOT NULL DEFAULT 0,
    dead          INTEGER NOT NULL DEFAULT 0,
    sum_temp      REAL    NOT NULL DEFAULT 0,
    max_temp      REAL    NOT NULL DEFAULT 0,
    sum_util      REAL    NOT NULL DEFAULT 0,
    sum_mem_used  REAL    NOT NULL DEFAULT 0,
    sum_mem_total REAL    NOT NULL DEFAULT 0,
    sum_vram_used REAL    NOT NULL DEFAULT 0,
    sum_vram_total REAL   NOT NULL DEFAULT 0,
    sum_decode    REAL    NOT NULL DEFAULT 0,
    disk_free     REAL    NOT NULL DEFAULT 0,
    disk_total    REAL    NOT NULL DEFAULT 0,
    last_requests INTEGER NOT NULL DEFAULT 0,
    last_errors   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (peer_id, ts)
);

CREATE INDEX idx_fleet_history_15m_ts ON fleet_history_15m (ts);

-- +goose Down
DROP INDEX idx_fleet_history_15m_ts;
DROP TABLE fleet_history_15m;
DROP INDEX idx_fleet_history_ts;
DROP TABLE fleet_history;
