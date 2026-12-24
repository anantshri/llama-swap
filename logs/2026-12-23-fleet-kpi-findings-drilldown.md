# 2026-12-23 — Fleet KPI strip, health findings, peer activity drill-down (#36)

## Symptom / request

Issue #36 asks for sparkDash-inspired additions to /fleet; the issue's
survey recommended the Tier 1 slice: fleet KPI strip with averages +
trends, health findings from payload data, per-peer drill-down into
activity.

## Diagnosis

/fleet had per-peer cards but no fleet-level view: totals chips were
cumulative request counts with no hardware averages or trends, no
health signal beyond the status pill, and no path from a peer card to
its request history. The activity API could filter by model but not by
peer (`ActivityFilter` had `Models`/`ModelScope`, no `PeerID`), and
`ActivityPage` read no hash params, so pre-filtered links could not
exist.

## Change

- fleet.js: fleet KPI strip (avg GPU temp/util, pool-based MEMORY and
  VRAM %, decode t/s; module-level 90-sample trend ring, unified pools
  counted once, percent ratios scaled ×100 for the pinned 0–100
  sparkline scale); findings chips (unreachable, temp ≥85/90 °C,
  RAM/VRAM ≥90/97 %, disk <10/5 %, >1 loaded model, catalog lastError;
  each links to the peer's activity); peer-card Activity links and
  loaded-model chips linking `#/activity?peer=<id>&model=<id>`;
  `FleetPage.refresh()` exposed.
- activity.js reads `peer`/`model` hash params at mount (router
  remounts on hash-path change); activityTable/activityGraphs take a
  `peer` option; api.js forwards it. In-flight panel labeled "all
  peers" when peer-pinned (entries carry no peer id).
- Server: `ActivityFilter.PeerID` → parameterized `peer_id = ?` in
  sqlite `activityWhere`; `activityRecordedModels(ctx, peerID)` scopes
  the recorded-model catalog before grouping (pair-walk unchanged);
  `?peer=` parsed in `parseActivityQuery` and `activityGraphWindow`.
- CSS: `.fleet-kpis/.fleet-kpi`, `.fleet-finding--warn/--critical`,
  `.fleet-activity-link`, `a.fleet-loaded-model` hover.

## Commands

    go test ./internal/...
    gofmt -w internal/store internal/server
    gosec GOOS=linux/darwin/windows            # 0 issues each
    aidc-scan                                   # clean
    pkill -f "llama-swap --config"; go build -o build/llama-swap .
    (server on 8081, fresh log verified)
    python3 scripts/ci/ui-selftest.py --url http://127.0.0.1:8081

## Verification

735 Go tests pass; selftests 187/187 (183 baseline + 4 new: KPI
values/trends, findings order+titles, drill-down hrefs, activity-page
hash-param plumbing). gosec clean on linux/darwin/windows; aidc-scan
clean.

## Notes

- A first selftest run reported "183/183 all green" but a stale
  llama-swap from an earlier session was already bound to 8081; the
  new tests never executed. The fresh-eyes reviewer hit the real
  failures (wrong expected VRAM % — box-a reports 2 GPUs so GPU totals
  sum per tick — and findings asserted in the wrong order) and traced
  the stale server. Re-ran after `pkill` + fresh build + log check:
  187/187.
- Review fixes folded in: M1 trend scale (ratios now ×100), L1 dead
  `genSpeed` destructure, L2 VRAM-only fleets no longer hide the KPI
  strip, L3 in-flight label; selftest gained a baseline-pinning
  regression guard (`,38` must not appear in the MEMORY trend points).
