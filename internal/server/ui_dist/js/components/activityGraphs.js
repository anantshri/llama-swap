// Activity graphs: window overview + model diagnostics charts for the
// Stats tab. Vanilla port of upstream's ActivityView/ActivityGraphs/
// Activity page. Vanilla port of upstream's ActivityView/ActivityGraphs/
// ActivityTokenHeatmap/ActivityDiagnosticGraphs Svelte components (#1435).
// Data comes from /api/metrics/overview and /api/metrics/diagnostics; the
// component fetches both for its window/model selection and re-renders.
import { el, escapeHtml, cleanupAll, on } from "../dom.js";
import { persistent } from "../store.js";
import { formatDuration } from "../util/format.js";
import { getActivityOverview, getActivityDiagnostics } from "../api.js";

const nf = new Intl.NumberFormat();

// Fixed palette for model colors; models beyond the palette reuse colors.
const PALETTE = [
  "#4e9afe", "#f59e0b", "#10b981", "#ef4444", "#8b5cf6",
  "#06b6d4", "#ec4899", "#84cc16", "#f97316", "#6366f1",
];

const WINDOWS = [
  { id: "1h", label: "1H" },
  { id: "12h", label: "12H" },
  { id: "24h", label: "24H" },
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
];

// Toggleable blocks on the Activity page. "histograms" hides the stats
// card's speed histograms (wired by pages/activity.js); the rest are graph
// sections. Routes and Tasks render in one grid cell but toggle separately.
export const graphSectionsHidden = persistent("activity-graph-hidden", []);
// The whole graphs card collapses to its header on the Stats tab; the
// choice persists per browser.
export const graphsCollapsed = persistent("stats-graphs-collapsed", false);
// Guard against a corrupted (non-array) persisted value blanking the card.
if (!Array.isArray(graphSectionsHidden.get())) graphSectionsHidden.set([]);

const SECTION_DEFS = [
  { key: "requests", label: "Requests" },
  { key: "tokens", label: "Tokens" },
  { key: "latency", label: "Request latency" },
  { key: "heatmap", label: "Output by hour" },
  { key: "donut", label: "Model share" },
  { key: "ratios", label: "Token ratios" },
  { key: "prompt", label: "Prompt sizes" },
  { key: "routes", label: "Routes" },
  { key: "tasks", label: "Tasks" },
  { key: "models", label: "Per-model diagnostics" },
];

// compact(n) renders large token/request counts as 1.2k / 3.4m.
function compact(n) {
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1) + "G";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

// fmtClock renders a bucket start as a short local time or date depending on
// the window the buckets span.
function fmtClock(unix, bucketSeconds) {
  const d = new Date(unix * 1000);
  if (bucketSeconds >= 86400) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: bucketSeconds < 3600 ? "2-digit" : undefined });
}

function modelColor(index) {
  return PALETTE[index % PALETTE.length];
}

// ratio(numerator, denominator) is a percentage in [0,100], NaN-safe.
function pct(numerator, denominator) {
  if (!denominator) return null;
  return (numerator / denominator) * 100;
}

// barRow is a labeled horizontal ratio bar used across diagnostics.
function barRow(label, value, denom, color, title) {
  const p = pct(value, denom);
  const width = p === null ? 0 : Math.min(100, p);
  const text = p === null ? "—" : p.toFixed(1) + "%";
  return `
    <div class="ag-bar-row" title="${escapeHtml(title ?? "")}">
      <span class="ag-bar-label">${escapeHtml(label)}</span>
      <span class="ag-bar-track"><span class="ag-bar-fill" style="width:${width}%;background:${color}"></span></span>
      <span class="ag-bar-value">${text}</span>
    </div>`;
}

export function ActivityGraphs({ peer = "" } = {}) {
  const window_ = persistent("activity-graph-window", "7d");
  const hiddenSections = graphSectionsHidden;
  const selected = new Set(); // model IDs the graphs filter on
  let overview = null;
  let diagnostics = null;
  let loading = false;
  let requestID = 0;

  const root = el(`
    <div class="card activity-graphs">
      <div class="ag-controls">
        <button class="activity-icon-btn" data-collapse-toggle title="Collapse graphs">
          <svg class="icon-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div class="ag-windows" data-windows role="tablist" aria-label="Time window"></div>
        <div class="ag-models" data-models></div>
        <div class="ag-sections" data-sections>
          <button class="activity-icon-btn" data-sections-toggle title="Show or hide graphs">
            <svg class="icon-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4"></path></svg>
          </button>
          <div class="activity-columns-menu" data-sections-pop style="display:none"></div>
        </div>
      </div>
      <div class="ag-body" data-body>
        <div class="ag-empty">No activity in this window</div>
      </div>
    </div>
  `);

  const windowsEl = root.querySelector("[data-windows]");
  const modelsEl = root.querySelector("[data-models]");
  const bodyEl = root.querySelector("[data-body]");
  const sectionsBtn = root.querySelector("[data-sections-toggle]");
  const collapseBtn = root.querySelector("[data-collapse-toggle]");

  // applyCollapsed folds the card to its header row: windows, model chips,
  // the sections menu and the body hide; the chevron stays as the handle.
  function applyCollapsed() {
    const collapsed = graphsCollapsed.get();
    root.classList.toggle("ag-collapsed", collapsed);
    collapseBtn.title = collapsed ? "Expand graphs" : "Collapse graphs";
    collapseBtn.querySelector("svg").style.transform = collapsed ? "rotate(-90deg)" : "";
  }
  collapseBtn.addEventListener("click", () => {
    graphsCollapsed.update((v) => !v);
    applyCollapsed();
  });
  const sectionsPop = root.querySelector("[data-sections-pop]");

  function renderWindows() {
    windowsEl.innerHTML = "";
    for (const w of WINDOWS) {
      const btn = document.createElement("button");
      btn.className = "ag-window-btn" + (window_.get() === w.id ? " ag-window-active" : "");
      btn.textContent = w.label;
      btn.addEventListener("click", () => {
        window_.set(w.id); // update() takes a function; update(w.id) threw
        renderWindows();
        refresh();
      });
      windowsEl.appendChild(btn);
    }
  }

  // renderModelChips shows one toggle per recorded model so the graphs (and
  // the table via setModelFilter consumers) can scope the window.
  function renderModelChips() {
    modelsEl.innerHTML = "";
    const recorded = overview?.recorded_models ?? diagnostics?.recorded_models ?? [];
    if (recorded.length === 0) return;
    const label = document.createElement("span");
    label.className = "ag-models-label";
    label.textContent = "Models:";
    modelsEl.appendChild(label);
    for (const m of recorded) {
      const on = selected.size === 0 || selected.has(m.id);
      const chip = document.createElement("button");
      chip.className = "ag-chip" + (on ? " ag-chip-on" : "");
      chip.textContent = m.id;
      chip.title = escapeHtml(m.peer_id ? `peer: ${m.peer_id}` : m.id);
      chip.addEventListener("click", () => {
        if (selected.has(m.id)) selected.delete(m.id);
        else selected.add(m.id);
        // An empty selection means "all models".
        renderModelChips();
        refresh();
      });
      modelsEl.appendChild(chip);
    }
    if (selected.size > 0) {
      const clear = document.createElement("button");
      clear.className = "ag-chip ag-chip-clear";
      clear.textContent = "all";
      clear.title = "Show every recorded model";
      clear.addEventListener("click", () => {
        selected.clear();
        renderModelChips();
        refresh();
      });
      modelsEl.appendChild(clear);
    }
  }

  function modelScope() {
    return [...selected];
  }

  async function refresh() {
    // The graphs scan whole windows per bucket; they do not need table-level
    // freshness, so a hidden tab skips the fetch until it returns.
    if (typeof document !== "undefined" && document.hidden) return;
    const id = ++requestID;
    const params = { window: window_.get() };
    const models = modelScope();
    if (models.length > 0) params.models = models;
    if (peer) params.peer = peer;
    loading = true;
    render();
    try {
      const [ov, diag] = await Promise.all([
        getActivityOverview(params),
        getActivityDiagnostics(params),
      ]);
      if (id !== requestID) return;
      overview = ov;
      diagnostics = diag;
      loading = false;
      render();
    } catch (error) {
      if (id !== requestID) return;
      loading = false;
      console.error("Failed to load activity graphs:", error);
      bodyEl.innerHTML = `<div class="ag-empty">Failed to load activity graphs</div>`;
    }
  }

  // ── overview sections ─────────────────────────────────────────────────────

  // timelineSVG draws one bar per bucket. `pick` maps a bucket's usage to the
  // plotted value. overlay, when given, adds a second series: mode "cap"
  // paints its share on top of each bar (error counts), mode "ghost" paints
  // a translucent bar behind the solid one for a larger companion value
  // (e.g. p95 behind p50). overlayLabel names it in tooltips.
  function timelineSVG(buckets, bucketSeconds, pick, unit, overlay) {
    if (!buckets || buckets.length === 0) return "";
    const H = 160;
    // The viewBox is 600 wide so the chart renders ~1:1 inside a half-width
    // grid cell (ag-grid) and 16px ag-tick labels stay readable.
    // left/bottom padding leaves room for the tick labels (ag-tick, 16px in
    // viewBox units — up to ~49 units wide for "123.4k") so they are not
    // clipped by the viewBox edge, and keeps the "0" y-tick clear of the
    // x-axis time labels.
    const PAD = { top: 10, right: 8, bottom: 26, left: 64 };
    const W = 600;
    const CH = H - PAD.top - PAD.bottom;
    const CW = W - PAD.left - PAD.right;
    const max = Math.max(
      ...buckets.map((b) => Math.max(pick(b), overlay ? overlay.pick(b) : 0)),
      1,
    );
    const bw = CW / buckets.length;
    const ticks = [0, 0.5, 1].map((f) => {
      const ty = H - PAD.bottom - f * CH;
      return `<line x1="${PAD.left - 6}" y1="${ty}" x2="${PAD.left}" y2="${ty}" class="hist-tick" />` +
        `<text x="${PAD.left - 9}" y="${ty + 4}" class="hist-label ag-tick" text-anchor="end">${compact(max * f)}</text>`;
    }).join("");

    const bars = buckets.map((b, i) => {
      const v = pick(b);
      const h = (v / max) * CH;
      const x = PAD.left + i * bw;
      const w = Math.max(bw - 1, 1);
      // i=0 is skipped: its label lands on the "from" corner label. Labels
      // whose text would reach the "to" corner label (a date is ~49 units
      // wide) are skipped too — the corner label already marks that edge
      // (30d daily buckets label i=n-2 otherwise).
      const label = i > 0 && i % Math.ceil(buckets.length / 8) === 0 && x + bw / 2 <= W - PAD.right - 82
        ? `<text x="${x + bw / 2}" y="${H - 4}" class="hist-label ag-tick" text-anchor="middle">${fmtClock(b.start, bucketSeconds)}</text>`
        : "";
      let overlayRect = "";
      let overlayTip = "";
      if (overlay) {
        const ov = overlay.pick(b) || 0;
        const ovH = (ov / max) * CH;
        if (overlay.mode === "cap") {
          const capH = Math.min(ovH, h);
          overlayRect = capH > 0
            ? `<rect x="${x}" y="${H - PAD.bottom - h}" width="${w}" height="${capH}" class="ag-bar-err" rx="1"></rect>`
            : "";
          if (ov > 0) overlayTip = `\n${compact(ov)} ${overlay.label}`;
        } else {
          overlayRect = ovH > 0
            ? `<rect x="${x}" y="${H - PAD.bottom - ovH}" width="${w}" height="${ovH}" class="ag-bar-ghost" rx="1"></rect>`
            : "";
          overlayTip = `\n${compact(ov)} ${overlay.label}`;
        }
      }
      return (overlay && overlay.mode === "ghost" ? overlayRect : "") +
        `<rect x="${x}" y="${H - PAD.bottom - h}" width="${w}" height="${h}" class="ag-bar" rx="1">` +
        `<title>${fmtClock(b.start, bucketSeconds)}\n${compact(v)} ${unit}${overlayTip}</title></rect>` +
        (overlay && overlay.mode === "cap" ? overlayRect : "") +
        label;
    }).join("");

    const from = fmtClock(buckets[0].start, bucketSeconds);
    const to = fmtClock(buckets[buckets.length - 1].start + bucketSeconds, bucketSeconds);
    return `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" class="ag-svg">
        <line x1="${PAD.left}" y1="${H - PAD.bottom}" x2="${W - PAD.right}" y2="${H - PAD.bottom}" class="hist-axis" />
        ${ticks}${bars}
        <text x="${PAD.left}" y="${H - 4}" class="hist-label ag-tick" text-anchor="start">${from}</text>
        <text x="${W - PAD.right}" y="${H - 4}" class="hist-label ag-tick" text-anchor="end">${to}</text>
      </svg>`;
  }

  // donutSVG renders per-model share of `pick` as an SVG donut with a legend.
  function donutSVG(models, pick, unit) {
    const usable = models.filter((m) => pick(m) > 0);
    if (usable.length === 0) return `<div class="ag-empty">No model usage yet</div>`;
    const total = usable.reduce((sum, m) => sum + pick(m), 0);
    const R = 52;
    const C = 2 * Math.PI * R;
    let offset = 0;
    const arcs = usable.map((m, i) => {
      const frac = pick(m) / total;
      const dash = `${frac * C} ${C - frac * C}`;
      const rot = (offset / total) * 360 - 90;
      offset += pick(m);
      return `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${modelColor(i)}" stroke-width="18" ` +
        `stroke-dasharray="${dash}" transform="rotate(${rot} 60 60)"><title>${escapeHtml(m.model)}: ${compact(pick(m))} ${unit}</title></circle>`;
    }).join("");
    const legend = usable.slice(0, 8).map((m, i) => {
      const frac = (pick(m) / total) * 100;
      return `<span class="ag-legend-item"><span class="ag-dot" style="background:${modelColor(i)}"></span>` +
        `${escapeHtml(m.model)} <span class="ag-legend-num">${frac.toFixed(0)}%</span></span>`;
    }).join("");
    return `
      <div class="ag-donut">
        <svg viewBox="0 0 120 120" class="ag-donut-svg">${arcs}</svg>
        <div class="ag-legend">${legend}</div>
      </div>`;
  }

  // heatmapSVG renders hourly output tokens as a weekday × hour grid using
  // the browser's local time, like upstream's ActivityTokenHeatmap.
  function heatmapSVG(hourly, bucketSeconds) {
    if (!hourly || hourly.length === 0) return `<div class="ag-empty">No token data yet</div>`;
    const max = Math.max(...hourly.map((b) => b.output_tokens), 1);
    // cells[weekday][hour] accumulates tokens; buckets may repeat a cell over
    // multi-week windows, so sum them.
    const cells = Array.from({ length: 7 }, () => new Array(24).fill(0));
    for (const b of hourly) {
      const d = new Date(b.start * 1000);
      cells[d.getDay()][d.getHours()] += b.output_tokens;
    }
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const cell = 26;
    // gutter fits the day labels ("Sun" at ag-tick size, end-anchored at
    // gutter-6) without clipping at the viewBox edge.
    const gutter = 44;
    const W = gutter + 24 * cell + 8;
    const H = 24 + 7 * cell + 8;
    const rect = cells.map((row, dow) => row.map((v, hour) => {
      const t = v / max;
      const opacity = v === 0 ? 0.06 : 0.15 + t * 0.85;
      const label = `${days[dow]} ${String(hour).padStart(2, "0")}:00\n${compact(v)} output tokens`;
      return `<rect x="${gutter + hour * cell}" y="${24 + dow * cell}" width="${cell - 2}" height="${cell - 2}" rx="3" ` +
        `fill="#4e9afe" opacity="${opacity.toFixed(2)}"><title>${label}</title></rect>`;
    }).join("")).join("");
    const hours = Array.from({ length: 24 }, (_, h) =>
      (h % 3 === 0
        ? `<text x="${gutter + h * cell + 11}" y="16" class="hist-label ag-tick" text-anchor="middle">${String(h).padStart(2, "0")}</text>`
        : "")).join("");
    const labels = days.map((d, dow) =>
      `<text x="${gutter - 6}" y="${24 + dow * cell + 16}" class="hist-label ag-tick" text-anchor="end">${d}</text>`).join("");
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" class="ag-svg ag-svg-heat">${hours}${labels}${rect}</svg>`;
  }

  function section(title, inner, extraClass = "") {
    return `<div class="ag-section ${extraClass}"><div class="ag-section-title">${title}</div>${inner}</div>`;
  }

  // renderOverview/renderDiagnostics return named section HTML instead of a
  // flat string so render() can compose them into the two-column ag-grid.
  function renderOverview() {
    if (!overview) return null;
    const bs = overview.bucket_seconds;
    const totalReqs = overview.buckets.reduce((s, b) => s + b.requests, 0);
    const totalOut = overview.buckets.reduce((s, b) => s + b.output_tokens, 0);
    const headline = `
      <div class="ag-headline">
        <span><strong>${nf.format(totalReqs)}</strong> requests</span>
        <span><strong>${compact(totalOut)}</strong> output tokens</span>
        <span>${new Date(overview.start * 1000).toLocaleString()} – ${new Date(overview.end * 1000).toLocaleString()}</span>
      </div>`;
    // The store only aligns an hourly series when the window bucket is
    // coarser than an hour (7d/30d -> hourly_tokens). For the 24h window the
    // main buckets already are that hourly series. The 1h (5-minute) and
    // 12h (30-minute) windows have no hourly series and their buckets do
    // not map onto the hour grid, so the section is skipped there.
    const hourly = overview.hourly_tokens?.length
      ? overview.hourly_tokens
      : (bs === 3600 ? overview.buckets : null);
    return {
      headline,
      requests: section("Requests", timelineSVG(overview.buckets, bs, (b) => b.requests, "requests", { mode: "cap", pick: (b) => b.http_errors, label: "errors" })),
      tokens: section("Tokens (input + output)", timelineSVG(overview.buckets, bs, (b) => b.input_tokens + b.output_tokens, "tokens")),
      donut: section("Model share", donutSVG(overview.models, (m) => m.requests, "requests")),
      heatmap: hourly ? section("Output tokens by hour", heatmapSVG(hourly, bs)) : "",
    };
  }

  // ── diagnostics sections ──────────────────────────────────────────────────

  function statusGroups(title, groups) {
    if (!groups || groups.length === 0) return "";
    const rows = groups.map((g) => {
      const errTotal = Object.values(g.errors ?? {}).reduce((s, n) => s + n, 0);
      const errText = errTotal > 0
        ? Object.entries(g.errors).map(([code, n]) => `${code}: ${nf.format(n)}`).join(", ")
        : "no errors";
      return barRow(g.label || title, g.requests - errTotal, g.requests, "#10b981", `${nf.format(g.requests)} requests — ${errText}`);
    }).join("");
    return section(title, `<div class="ag-bars">${rows}</div>`);
  }

  function renderDiagnostics() {
    if (!diagnostics) return null;
    const bs = diagnostics.bucket_seconds;

    // cache/draft/reasoning ratios over time, aggregated across buckets.
    const sumNum = (pick) => diagnostics.buckets.reduce((s, b) => s + pick(b), 0);
    const cacheDen = sumNum((b) => b.cache.denominator);
    const draftDen = sumNum((b) => b.draft.denominator);
    const reasonDen = sumNum((b) => b.reasoning.denominator);
    const ratios = [
      barRow("Cache hit", sumNum((b) => b.cache.numerator), cacheDen, "#10b981", "cached input tokens / input tokens"),
      barRow("Draft (speculative)", sumNum((b) => b.draft.numerator), draftDen, "#8b5cf6", "draft tokens / output tokens"),
      barRow("Reasoning", sumNum((b) => b.reasoning.numerator), reasonDen, "#f59e0b", "reasoning tokens / output tokens"),
    ].join("");

    // latency over the window: typical (median) vs slowest-5% per bucket,
    // in plain words — no percentile jargon on the page.
    const lat = diagnostics.buckets.filter((b) => b.latency);
    let latency = "";
    if (lat.length > 0) {
      latency = section("Request latency", timelineSVG(
        lat.map((b) => ({ start: b.start, requests: b.latency.p50_ms })),
        bs, (b) => b.requests, "ms typical",
        { mode: "ghost", pick: (b) => (b.latency ? b.latency.p95_ms : 0), label: "slowest 5%" },
      ) + `<div class="ag-dim">Time per request. Each bar is the typical request; the pale bar behind it is how long the slowest 5% took.</div>`);
    }

    // prompt sizes with prefill/decode speeds: a compact table — one row
    // per size bucket, p50 as the value over an inline bar scaled to the
    // column max, p10/p90 as dim context, samples at the end.
    const sizeRows = (diagnostics.prompt_sizes ?? []).filter(
      (p) => (p.prefill?.samples ?? 0) + (p.decode?.samples ?? 0) > 0,
    );
    let prompt = "";
    if (sizeRows.length > 0) {
      const maxP = Math.max(...sizeRows.map((p) => (p.prefill?.samples ? p.prefill.p50 : 0)), 1e-9);
      const maxD = Math.max(...sizeRows.map((p) => (p.decode?.samples ? p.decode.p50 : 0)), 1e-9);
      const speedCell = (label, s, max, hue) => {
        const on = (s?.samples ?? 0) > 0;
        // "typical" is the median (p50); the dim context is the 10th–90th
        // percentile range, spelled out in the tooltip.
        const ctx = on ? `${Math.round(s.p10)}–${Math.round(s.p90)}` : "—";
        const tip = on
          ? `Typical ${Math.round(s.p50)} ${label} tok/s — 80% of requests ran between ${Math.round(s.p10)} and ${Math.round(s.p90)} tok/s`
          : `No ${label} samples in this size range`;
        return `<td class="ag-pt-cell" title="${escapeHtml(tip)}"><div class="ag-pt-line"><span class="ag-pt-val">${on ? compact(s.p50) : "—"}</span>` +
          `<div class="ag-pt-track"><div class="ag-pt-fill" style="width:${on ? ((s.p50 / max) * 100).toFixed(1) : 0}%;background:${hue}"></div></div></div>` +
          `<span class="ag-pt-ctx">${escapeHtml(ctx)}</span></td>`;
      };
      const rows = sizeRows.map((p) => {
        const range = p.min_tokens === 0 ? "&lt; 1k" : `≥ ${compact(p.min_tokens)}`;
        const samples = (p.prefill?.samples ?? 0) + (p.decode?.samples ?? 0);
        return `<tr><td class="ag-pt-size">${range}</td>` +
          speedCell("prefill", p.prefill, maxP, "#8b5cf6") +
          speedCell("decode", p.decode, maxD, "#10b981") +
          `<td class="ag-pt-samples">${nf.format(samples)}</td></tr>`;
      }).join("");
      prompt = section("Prompt size vs speed",
        `<table class="ag-pt-table"><thead><tr><th>Size</th><th>Prefill tok/s</th><th>Decode tok/s</th><th>Samples</th></tr></thead><tbody>${rows}</tbody></table>`);
    }

    // per-model cards. Latency in plain words: "typical" is the median
    // request, "slowest 5%" the p95 — with a tooltip spelling it out.
    const cards = (diagnostics.models ?? []).map((m, i) => {
      const hasLat = m.latency && m.latency.samples > 0;
      const lat = hasLat
        ? `typical ${formatDuration(m.latency.p50_ms, { precision: 1, subSecondMs: true })} · slowest 5% ${formatDuration(m.latency.p95_ms, { precision: 1, subSecondMs: true })} · ${nf.format(m.latency.samples)} requests`
        : "no latency data";
      const latTitle = hasLat
        ? "Half of the requests were faster than the typical time; the slowest 5% took at least the second value. Percentiles are computed per bucket by the model's server where reported."
        : "";
      return `<div class="ag-model-card"><div class="ag-model-name">` +
        `<span class="ag-dot" style="background:${modelColor(i)}"></span>${escapeHtml(m.model)}</div>` +
        barRow("Cache hit", m.cache.numerator, m.cache.denominator, "#10b981", "cached input tokens / input tokens") +
        barRow("Draft", m.draft.numerator, m.draft.denominator, "#8b5cf6", "draft tokens / output tokens") +
        barRow("Reasoning", m.reasoning.numerator, m.reasoning.denominator, "#f59e0b", "reasoning tokens / output tokens") +
        `<div class="ag-model-lat"${latTitle ? ` title="${escapeHtml(latTitle)}"` : ""}>${escapeHtml(lat)}</div></div>`;
    }).join("");

    return {
      ratios: section("Token ratios", `<div class="ag-bars">${ratios}</div>`),
      latency,
      prompt,
      routes: statusGroups("Routes", diagnostics.routes),
      tasks: statusGroups("Tasks", diagnostics.tasks),
      models: cards ? section("Per-model diagnostics", `<div class="ag-model-cards">${cards}</div>`) : "",
    };
  }

  // renderSectionsMenu shows the show/hide popover; checkboxes write the
  // hidden set and the graph body re-renders via its subscription.
  let sectionsOpen = false;
  function renderSectionsMenu() {
    if (!sectionsOpen) {
      sectionsPop.style.display = "none";
      return;
    }
    const hidden = new Set(hiddenSections.get());
    sectionsPop.innerHTML = `<div class="activity-columns-head">Graphs</div>` +
      SECTION_DEFS.map((s) => `
        <label class="activity-columns-item">
          <input type="checkbox" data-graph-section="${s.key}" ${hidden.has(s.key) ? "" : "checked"} />
          ${escapeHtml(s.label)}
        </label>`).join("");
    sectionsPop.style.display = "";
    sectionsPop.querySelectorAll("[data-graph-section]").forEach((cb) =>
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-graph-section");
        const cur = hiddenSections.get();
        if (cb.checked) hiddenSections.set(cur.filter((k) => k !== key));
        else hiddenSections.set([...cur, key]);
      })
    );
  }

  sectionsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    sectionsOpen = !sectionsOpen;
    renderSectionsMenu();
  });
  const offSectionsMenu = [
    on(document, "click", (e) => {
      if (!sectionsOpen) return;
      if (!sectionsPop.contains(e.target) && !sectionsBtn.contains(e.target)) {
        sectionsOpen = false;
        renderSectionsMenu();
      }
    }),
    on(document, "keydown", (e) => {
      if (e.key === "Escape" && sectionsOpen) {
        sectionsOpen = false;
        renderSectionsMenu();
      }
    }),
  ];

  function render() {
    renderModelChips();
    if (loading) {
      bodyEl.innerHTML = `<div class="ag-empty">Loading…</div>`;
      return;
    }
    if (!overview && !diagnostics) {
      bodyEl.innerHTML = `<div class="ag-empty">No activity in this window</div>`;
      return;
    }
    const ov = renderOverview() ?? {};
    const dg = renderDiagnostics() ?? {};
    // Two-column layout: tall timeline charts pair with same-height
    // neighbors instead of stacking ten full-width rows; empty sections
    // drop out so the grid stays even. Hidden sections (graph menu) drop
    // out too; Routes and Tasks share a cell, shown while either is on.
    // Order: traffic (requests/tokens/heatmap) first, timing and model
    // mix next, then prompt performance, origins, and per-model detail.
    const hidden = new Set(hiddenSections.get());
    const routesCell = [
      hidden.has("routes") ? "" : (dg.routes ?? ""),
      hidden.has("tasks") ? "" : (dg.tasks ?? ""),
    ].join("");
    const cells = [
      ["requests", ov.requests, false],
      ["tokens", ov.tokens, false],
      ["heatmap", ov.heatmap, false],
      ["latency", dg.latency, false],
      ["donut", ov.donut, false],
      ["ratios", dg.ratios, false],
      ["prompt", dg.prompt, false],
      ["routes-tasks", routesCell, false],
      ["models", dg.models, true],
    ].filter(([key, html]) => html && !hidden.has(key));
    if (cells.length === 0) {
      bodyEl.innerHTML = `<div class="ag-empty">All graphs hidden — use the graph menu to show them again.</div>`;
      return;
    }
    bodyEl.innerHTML = (ov.headline ?? "") +
      `<div class="ag-grid">` +
      cells.map(([key, html, wide]) => `<div class="ag-cell${wide ? " ag-cell--wide" : ""}">${html}</div>`).join("") +
      `</div>`;
  }

  const subs = [
    hiddenSections.subscribe(() => render()),
    ...offSectionsMenu,
  ];

  renderWindows();
  applyCollapsed();
  refresh();

  return {
    el: root,
    refresh,
    destroy() {
      cleanupAll(subs);
    },
  };
}
