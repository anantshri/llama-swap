# 2026-12-24 — Fleet UI redesign (sparkDash visual language)

## Symptom / request

User unhappy with /fleet cohesion vs sparkDash's README screenshot —
"a mess": nested bordered boxes, charts with disconnected value text,
single hue, stacked text lines.

## Diagnosis

Studied the sparkDash screenshot (downloaded
.github/screenshot.png, viewed directly): its cohesion comes from
labeled metric bars, big bold numerals, uppercase micro-labels, one
hue per quantity reused across every element type, hairline dividers
instead of nested borders, tinted model pills. Then screenshotted our
own page (new scripts/dev/fleet-screenshot.py, playwright + fetch
route mocks) to design against reality instead of memory.

## Change

- Peer cards: header (status dot, name link, status pill,
  right-aligned version, Activity pill) over a hairline; borderless
  count pairs; labeled metric bars (MEMORY, VRAM, GPU TEMP, GPU, CPU,
  DISK — memory first, unified folded, disk only when reported) with
  hue-coded proportion bars + 72px inline trend sparkline + right
  value; temp bar amber → red ≥90°C; decode headline (big amber
  numeral + tok/s) with loaded-model pills in a hairline-topped
  footer; GPU names/catalog as muted lines; configured models as gray
  pills.
- Fleet KPI tiles: uppercase label, 1.6rem value + unit suffix, soft
  area chart (polygon, fill-opacity 0.14 — avoids SVG gradient-id
  duplication), auto-fit tile grid.
- Metric hues as CSS custom properties on .page-fleet (temp amber,
  util purple, mem sky, vram teal, cpu slate, disk green, decode
  amber), reused across bars/sparklines/tiles; theme-var based so
  light + dark both work (screenshotted both).
- scripts/dev/fleet-screenshot.py added (mock /api/fleet* via playwright
  routes; --theme dark supported).

## Commands

    go build -o build/llama-swap .   # ALWAYS before selftest: UI is embedded
    ui-selftest                       # 191/191
    python3 scripts/dev/fleet-screenshot.py --url ... [--theme dark]

## Verification

191/191 selftests on a verified-fresh server (checked served fleet.js
for new markers); before/after screenshots reviewed in light + dark;
semgrep/gitleaks clean; Go suite untouched.

## Notes

- Rewrite touched selftest assertions for the new markup (metric rows,
  hues, decode headline); count-box/KPI/findings/history assertions
  survived unchanged where the markup did.
- Two self-visible failures during the loop were real bugs caught by
  the rewritten tests: dropped ×100 on memory/VRAM tile values, and
  decode-num textContent now includes the unit span.
- A stale binary (old embedded UI) produced a fake green run and an
  outdated screenshot mid-loop — the embed-compile cycle requires a
  rebuild before every verification; verified served fleet.js by
  grepping for new markers before trusting any run.
