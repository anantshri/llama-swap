# 2026-12-24 — Fleet stat boxes + Tools & MCP dummy-data seeder

## Symptom / request

(1) /fleet per-peer stat line ("6.2k requests 43.7M in … 41.3 t/s")
should render as smaller count-style boxes. (2) The Tools & MCP
section wasn't showing; asked for dummy data to preview it.

## Diagnosis

(2) is not a regression: the Tools & MCP card lives on the Stats tab
(stats.js → /api/metrics/tools) and renders a "No tool activity
recorded yet" hint until tool traffic exists. The instance had none.
The tool_calls schema: one row per offered definition or called tool
(outcome 'called'/'offered'), with source grouping applied by
toolstats.go (mcp__server__tool → mcp:server, prefix__tool → prefix,
bare → local) and targets extracted from known argument keys.

## Change

- fleet.js/newpages.css: per-peer detail line → `.fleet-stat` boxes
  (value + tiny uppercase label: req / in tok / out tok / cached /
  t/s, last only when a peer model speed exists).
- scripts/dev/seed-tool-stats.py: stdlib python seeder for a dev
  activity DB — activity rows (metered chat, mixed statuses, local +
  peer routes) plus offered/called tool_calls with MCP-style names;
  verified against a DB built from the repo's own migrations.

## Commands

    python3 scripts/dev/seed-tool-stats.py --db <store.path>
    go build -o build/llama-swap . ; ui-selftest

## Verification

190/190 selftests on a fresh server; Go suite green; semgrep/gitleaks
clean (bandit unavailable here; script is stdlib-only with
parameterized SQL).

## Notes

The seeder targets a THROWAWAY/dev DB only — it appends rows and the
user's live instance should be stopped first (WAL write lock).
