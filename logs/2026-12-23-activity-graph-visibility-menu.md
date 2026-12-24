# 2026-12-23 — Activity graphs: show/hide menu (+ listener-leak fixes)

## Symptom / request

The /activity graphs card shows ten sections; user asked for an option
to hide individual graph types.

## Change

- activityGraphs.js: `hiddenSections` persistent store
  (`activity-graph-hidden`, stores hidden keys so future sections
  default visible); SECTION_DEFS list; sliders-icon button + popover
  in `.ag-controls` (reuses the table's `.activity-columns-menu`
  styles, right-anchored via `.ag-sections`); render() filters grid
  cells; Routes+Tasks share a cell shown while either is visible;
  hiding everything renders a recovery hint.
- Menu document listeners (new menu + pre-existing table columns
  menu) moved onto `dom.js` `on()` and removed in `destroy()` — they
  previously survived SPA navigation and compounded per visit
  (fresh-eyes finding M1; the table half was pre-existing).
- Persisted column/section lists sanitized to arrays (corrupt values
  previously threw in render and blanked the card) — fresh-eyes L3,
  applied to both components.
- Selftest: graphs group resets production `activity-graph-*`
  localStorage keys at start; menu test restores in `finally`
  (fresh-eyes M2 — a mid-test failure previously left "tokens" hidden
  and cascaded).

## Commands

    pkill -x llama-swap; go build -o build/llama-swap .
    curl -s .../ui/js/components/activityGraphs.js | grep -c data-graph-section  # 3, fresh
    python3 scripts/ci/ui-selftest.py --url http://127.0.0.1:8081   # 182/182
    python3 /tmp/opencode/menu.py                                   # menu screenshots
    aidc-scan                                                       # clean

## Verification

182/182 selftests; playwright shots: menu open (10 checkboxes) and a
5-hidden filtered card reflowing without gaps; `aidc-scan` clean.

## Notes

- Two harness `expect(...).not.*` failures while writing the test —
  the tiny harness has `notToContain`, no `.not` chain.
- `pkill -f` matched the running shell's own command line (SIGTERM'd
  the session); use `pkill -x llama-swap` for exact process-name
  matching.
- Known cosmetic gap (not fixed): the "Output by hour" checkbox is a
  silent no-op on the 1H/12H windows (section not rendered there).

## Round 2 (same day) — clipping, fleet fallback, histograms toggle

Follow-ups from use:

1. **Menu clipped by the card**: `.card { overflow: hidden }` cut the
   popover whenever the card was short (few sections on). Graphs card
   sets `overflow: visible`; verified with a 351px card — the 408px
   popover renders fully past its edge (playwright geometry check).
2. **/fleet showed only CPU and RAM**: peers on older builds send
   gpu_stats with a single (latest) reading, so VRAM/GPU/TEMP series
   had <2 points and sparkCard dropped the cards. sparkCard now
   renders from one reading (current value, hover notes the missing
   history). Also fixed a double value label (sparkSVG emitted
   .fleet-spark-now AND sparkCard added a second one).
3. **Histograms in the menu**: graphSectionsHidden store moved to
   module scope and exported; SECTION_DEFS gains "Speed histograms";
   pages/activity.js toggles the stats card's .activity-histograms
   from a subscription.

Selftest: fleet mock gains mini-box (single-tick peer) asserting 5
current-value cards without trend lines; totals assertions updated.
182/182 selftests; aidc-scan clean.

**Gotchas**: embedded __selftest.html needs `go build` after every
edit (a test-only edit without rebuild runs stale code); `pkill -f`
self-matched the shell's own command line (use `pkill -x`); the
popover must be opened before clicking its checkboxes in playwright.

## Round 3 (same day) — unified-memory peers (GB10/DGX Spark)

User: on GB10/DGX Spark there is no RAM/VRAM split; discrete-GPU
boxes do have one. Fleet render now compares reported totals per peer
(GPU total within 5% of system total → unified) and collapses RAM +
VRAM into one full-width MEMORY (UNIFIED) card, pairing CPU with GPU
util — the spark grid stays even in both layouts. Detection is
value-based on purpose: the perf stream has no unified flag and the
hardware catalog's memory.kind is unreliable across detectors.

Selftest: spark-box peer (GPU total == system total) asserts the
4-card layout (TEMP wide, CPU|GPU, MEM wide, no VRAM); mini-box
totals made distinct from sys so it stays on the discrete path.
183/183 selftests; aidc-scan clean.
