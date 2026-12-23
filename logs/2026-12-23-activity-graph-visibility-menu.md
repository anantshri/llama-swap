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
