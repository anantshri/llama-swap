# 2026-12-23 — Fleet history tiers, band charts, error/delta chips (#36 Tier 2)

## Symptom / request

"lets sort Tier 2 and 3 also" — after Tier 1 landed, implement issue
#36's Tier 2 (history tiers, band charts, error counts + per-poll
deltas) and deal with Tier 3 (file as separate issues).

## Diagnosis

- The fleet page only showed a 40-tick in-memory window per peer; the
  moment no dashboard was open, nothing was recorded. No persisted
  fleet history existed.
- `/api/metrics/stats` carried no error count (ActivityUsage records
  HTTPError but ActivityStats didn't expose it).
- sparklines were single polylines; no median/band rendering existed.
- `/api/hardware` is static inventory (capacity bytes only) — live
  gauges must come from `/api/performance`'s latest tick, same as the
  fleet page's own cards.

## Change

- New `store.FleetHistoryRepository` + migration 00014: raw 1-minute
  samples (48 h) and 15-minute rollups (30 d). Dead probes store
  live=0 rows (downtime) and don't dilute rollup averages; counters
  are cumulative so rates are deltas seeded with a pre-window baseline
  row (first-ever sample = rate 0); counter resets clamp at 0.
- Background sampler in the Server (started in New, stopped via
  shutdownCtx so hot reloads rebind it), probing stats + performance
  per peer per minute with the fleet page's timeouts/concurrency and
  an overlap guard; prunes every round.
- `GET /api/fleet/history?window=1h|6h|24h|7d|30d` (operator): raw
  tier for short windows, rollup for 7d/30d.
- Fleet UI: history card with 1H–30D tabs and seven median+min/max
  band charts (TEMP/UTIL/MEMORY/VRAM/DECODE/REQ/MIN/ERR/MIN), 60 s
  poll; totals strip gains Errors and Req/min chips (placeholder "—"
  until two rounds >= 30 s apart).
- `/api/metrics/stats` now returns `total_http_errors`.
- Tier 3 drafted in `plans/tier3-issue-drafts.md` (gh unauthenticated
  here): kiosk, alerting, integrations, benchmarks, i18n + the
  wontfix rationale for GPU clock/power control, and a suggested #36
  follow-up comment.

## Commands

    go test ./internal/...
    gosec GOOS=linux/darwin/windows           # 0 issues x3
    aidc-scan                                  # clean
    go build -o build/llama-swap .
    pkill stale server; verify port free + served fleet.js fresh
    python3 scripts/ci/ui-selftest.py --url http://127.0.0.1:8081

## Verification

All internal tests pass (737 in the touched packages); coverage of new
Go code: InsertSample 89.5 / History 91.9 / fleetHistoryRound 85.3 /
fleetSamplePeer 96.9 / foldLatestTick 96.4 / handleAPIFleetHistory
81.8; selftests 189/189 on a verified-fresh server (checked served
fleet.js contains the new markers before running); gosec clean x3
GOOS; aidc-scan clean. TestNosecLedgerInSync required a ledger update
for the two new G202 markers (118 -> 120 in docs/
gosec-suppressions.md) and gosec flagged three real G104s on an early
baseRows.Close() — fixed by explicit discard, not suppressed.

## Notes

- Migration numbering: `internal/store/migrations/` is a stale
  directory (tracked but not embedded); the live set is
  `internal/store/sqlite/migrations/` (embedded by sqlite.go, files up
  to 00013). The first migration attempt wrote to the stale dir as
  00007 and silently didn't run — caught by the store test ("no such
  table"), moved to sqlite/migrations/00014.
- Tier 3 is not implemented and not planned: the drafts file records
  the sparkDash-inspired ideas as **aspirational only** — they are not
  the project owner's ideas for llama-swap. Nothing to file.
- Fresh-eyes review found and I fixed: (H1) dead/partial probes stored
  0 counters, so the next live round's rate spiked to the peer's whole
  lifetime count — now -1 sentinels + carry-forward baseline in the
  rate math, pinned by a live→dead→live regression case; (M1) rollup
  fold double-counted re-inserted minutes — now idempotent (bucket
  counts minutes, keeps the minute's first reading); (M2) band pickers
  treated valid zeros (idle util, quiet err/min) as missing — only
  temp/decode 0s are sentinels; (L1) sentinel off-by-one after a
  fully-dead bucket — covered by the prev<0 guard; (L2) removed a dead
  atomic overlap guard (round runs inline in the ticker goroutine);
  (L3) history-card visibility now owned by the fleet render via a
  peer-count gate. Re-verified after fixes: full suite, 189/189
  selftests on a fresh server, gosec 0 x3 GOOS, aidc-scan clean.
