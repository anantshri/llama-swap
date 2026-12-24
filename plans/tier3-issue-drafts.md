# Tier 3 ideas — aspirational, NOT the project roadmap

These are sparkDash-inspired observations recorded for completeness
during the issue #36 survey. **They are not ideas the project owner has
for llama-swap and nothing here is planned.** Do not file these issues
unless a real user asks for one; the sketches below exist only so an
idea can be picked up cheaply if demand ever appears. The GPU clock/
power-limit item at the bottom is a recorded wontfix rationale, not a
plan.

---

## Draft 1 — Fleet kiosk / wall-display mode

    gh issue create --title "fleet: kiosk / wall-display mode" --body-file - <<'EOF'
### Idea (sparkDash-inspired, issue #36 Tier 3)

sparkDash has a KioskPage: a fullscreen, chrome-less auto-rotating view
of dashboard pages for a wall-mounted display.

### Proposal

A `/ui/#/kiosk` route that mounts the fleet page (and optionally
activity graphs) fullscreen: hides nav/sidebar, larger type, auto-rotates
between views every N seconds, dark theme forced, polls at the regular
cadence. Mostly UI work in `ui_dist/js/pages/` + router.js; no new
endpoints.

### Notes

- Requires the viewer to hold an operator grant (fleet data is
  operator-only today) — consider a read-only kiosk grant.
EOF

## Draft 2 — Health alert notifications

    gh issue create --title "alerts: notify on fleet health findings" --body-file - <<'EOF'
### Idea (sparkDash-inspired, issue #36 Tier 3)

sparkDash has an alert engine (conditions → engine → notifier
channels). llama-swap's fleet page now computes health findings
(unreachable peers, GPU temp, memory/disk pressure, catalog errors) but
only renders them in the UI.

### Proposal

- Alert rules evaluated server-side on the fleet sampler's 1-minute
  rounds (internal/server/fleethistory.go already probes every peer and
  stores readings — the evaluation hook belongs there).
- Rule types: peer down N minutes, temp >= X for M minutes, memory/
  disk thresholds, activity error-rate spikes (samples already carry
  request/error counters).
- State: firing/resolved transitions persisted (store.KeyValue is a
  fit), so restarts don't re-page.
- Channels to start with: webhook + SMTP; the architecture should make
  others (Slack/Discord/Telegram) additive.

### Notes

Needs config surface (alerts: section) and a settings UI page. This is
the largest Tier 3 item; break into design issue first.
EOF

## Draft 3 — External integrations (Home Assistant / Glance / MQTT)

    gh issue create --title "integrations: Home Assistant / Glance / MQTT exposure of fleet state" --body-file - <<'EOF'
### Idea (sparkDash-inspired, issue #36 Tier 3)

sparkDash ships Glance widgets, Home Assistant sensors and MQTT
publication of unit state.

### Proposal

Before adding per-product glue, expose a stable machine-readable fleet
snapshot that integrations can consume:

- Prometheus /metrics already exists — extend with per-peer gauge
  families (up, temp, util, memory, errors/min) from the fleet sampler
  store, labeled by peer_id.
- Then, in order of demand: Home Assistant (a llama-swap integration
  consuming the Prometheus exporter or a small REST sensor), Glance
  (custom API widget over /api/fleet), MQTT (optional publisher with
  a retained per-peer topic).

### Notes

/api/fleet never exposes peer API keys or proxy URLs; keep that
invariant in any new surface. Gauge naming: llama_swap_peer_*.
EOF

## Draft 4 — Decode/prefill benchmarks + prompt showcase

    gh issue create --title "benchmarking: decode/prefill benchmarks and prompt showcase" --body-file - <<'EOF'
### Idea (sparkDash-inspired, issue #36 Tier 3)

sparkDash runs Decode/Prefill/Quality benchmarks and a "Prompt
Showcase".

### Proposal

Activity rows already record per-request prompt/decode speeds and
token counts (store.ActivityLogEntry.Tokens), so the first slice needs
no new probing: a benchmark view that replays a fixed prompt set
through a model via the existing proxy path and plots decode/prefill
t/s against the recorded per-model distributions (histograms exist in
ActivityStats). Quality scoring is out of scope for a router; a
quality-oriented variant would send rubric-graded prompts and is a
separate discussion.

### Notes

Benchmarks load models and burn GPU time — needs an explicit operator
action, a concurrency guard (one benchmark at a time), and a way to
cancel. Never auto-run.
EOF

## Draft 5 — UI internationalization

    gh issue create --title "ui: internationalization (zh-CN first)" --body-file - <<'EOF'
### Idea (sparkDash-inspired, issue #36 Tier 3)

sparkDash ships zh-CN / zh-TW / ko translations.

### Proposal

Only worth doing with demonstrated demand: the UI is hand-authored
vanilla ES modules with no build step, so a tiny dictionary-based i18n
module (no framework) fits the repo: strings.js with locale maps, a
t(key) helper, a language preference in settings. Start with zh-CN if
there are actual users; translate the fleet + activity pages first.

### Notes

Do not introduce a build step or heavy i18n framework for this — the
repo's UI constraint is "hand-authored vanilla ES modules, no build
step" (AGENTS.md).
EOF

## Not filed — fleet-wide GPU clock cap / power limit

sparkDash can cap clocks / set power limits because it SSHes into the
hosts with root. llama-swap is an HTTP-only router: peers are reachable
only over their control-plane API, and exposing "set my GPU power
limit" over HTTP would require shipping a privileged agent on every
peer — a different product shape and a serious security surface.
Recommend wontfix on #36 (documented here instead); if peer-side
telemetry/limits are ever wanted, design a signed, opt-in peer plugin
first.

---

## Suggested #36 follow-up comment

    gh issue comment 36 --repo anantshri/llama-swap --body-file - <<'EOF'
Update: Tier 1 and Tier 2 are implemented on main.

- **Tier 1**: fleet KPI strip (averages + client-side trends), health
  findings chips (payload-only rules), and per-peer drill-down links
  into /activity (`#/activity?peer=…`), backed by a first-class
  `?peer=` filter on the activity list/overview/diagnostics endpoints.
- **Tier 2**: fleet sampler stores per-peer readings every minute
  (48 h) with 15-minute rollups (30 d); /fleet gained a history card
  with 1H–30D windows and median/min–max band charts (temp, util,
  memory, VRAM, decode, req/min, err/min); totals gained an error
  count and per-minute request delta (`total_http_errors` exposed via
  /api/metrics/stats).
- **Tier 3**: not planned — the sparkDash-inspired leftovers are
  recorded as aspirational ideas only (plans/tier3-issue-drafts.md,
  do not file unless someone asks). GPU clock/power control is a
  wontfix — see the rationale in the drafts.

Remaining Tier 2 ideas not built: crosshair linking between charts and
server-side p50/min/max precomputation (bands are computed client-side
from stored buckets today).
EOF
