// Fleet page: live status and stats for every configured peer (issue #31).
// The backend probes the peers server-side (peer API keys never reach the
// browser) and caches the round for a few seconds; the page polls on top of
// that. The fleet KPI strip, health findings and activity drill-down links
// follow issue #36 (sparkDash-inspired, built only from the /api/fleet
// payload — no new peer probes).
import { el, cleanupAll } from "../dom.js";
import { getFleet, getFleetHistory } from "../api.js";
import { connectionState } from "../theme.js";

const nf = new Intl.NumberFormat();
const POLL_MS = 10000;

const STATUS_LABEL = {
  live: "Live",
  upstream: "Upstream",
  unreachable: "Unreachable",
};

// ── health thresholds (#36) ────────────────────────────────────────────────
// sparkDash-style finding rules that need only the fleet payload: temps,
// memory/disk pressure, multi-model loads and catalog errors. Rules that
// need host access (Xid/OOM, SMART, link speeds) have no HTTP equivalent
// and are deliberately absent.
const TEMP_WARN_C = 85;
const TEMP_CRIT_C = 90;
const MEM_WARN = 0.9;
const MEM_CRIT = 0.97;
const DISK_WARN = 0.1;
const DISK_CRIT = 0.05;

function formatCompact(n) {
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1) + "G";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n ?? 0);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}


// ── sparkline helpers ──────────────────────────────────────────────────────

// sparkSVG renders a small line chart for a values series. `max` pins the
// scale (for memory/percent/temperature series); 0 scales to the data.
function sparkSVG(values, max) {
  if (!values || values.length < 2) return "";
  const W = 220;
  const H = 44;
  const peak = max > 0 ? max : Math.max(...values, 1);
  const step = W / (values.length - 1);
  const y = (v) => (H - 6 - (Math.min(v, peak) / peak) * (H - 12)).toFixed(1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${y(v)}`).join(" ");
  const last = values[values.length - 1];
  return `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="fleet-spark-svg">
      <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5" class="fleet-spark-line"/>
      <circle cx="${W}" cy="${y(last)}" r="2.5" class="fleet-spark-dot"/>
    </svg>`;
}

// sparkAreaSVG is the fleet-tile chart: a line over a soft area fill with an
// end dot, sparkDash-tile style. Fewer than 2 samples renders nothing.
function sparkAreaSVG(values, max) {
  if (!values || values.length < 2) return "";
  const W = 220;
  const H = 48;
  const peak = max > 0 ? max : Math.max(...values, 1e-9);
  const step = W / (values.length - 1);
  const y = (v) => (H - 8 - (Math.min(v, peak) / peak) * (H - 18)).toFixed(1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${y(v)}`).join(" ");
  const area = `0,${H - 4} ${pts} ${(W).toFixed(1)},${H - 4}`;
  const last = values[values.length - 1];
  return `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="fleet-kpi-spark">
      <polygon points="${area}" class="fleet-kpi-area"/>
      <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5" class="fleet-spark-line"/>
      <circle cx="${W}" cy="${y(last)}" r="2.5" class="fleet-spark-dot"/>
    </svg>`;
}

// perfSeries flattens the peer's /api/performance payload into chart series:
// cpu (avg of per-core utils, %), ram used/total (MB), vram used/total (MB,
// summed across GPUs), gpu util (avg %), and the disk state from the last
// system tick.
function perfSeries(perf) {
  const out = {
    cpu: [], ramUsed: [], ramTotal: null, vramUsed: [], vramTotal: null,
    gpuUtil: [], gpuTemp: [], disk: null,
  };
  if (!perf || !perf.enabled) return out;

  const sys = perf.sys_stats ?? [];
  for (const t of sys) {
    const cores = t.cpu_util_per_core ?? [];
    const avg = cores.length > 0 ? cores.reduce((a, b) => a + b, 0) / cores.length : 0;
    out.cpu.push(avg);
    out.ramUsed.push(t.mem_used_mb ?? 0);
    if (t.mem_total_mb) out.ramTotal = t.mem_total_mb;
    if (t.disk_total_mb || t.disk_free_mb) {
      out.disk = { total: t.disk_total_mb ?? 0, free: t.disk_free_mb ?? 0 };
    }
  }

  // gpu_stats is one snapshot per GPU per tick; fold by timestamp. Temp is
  // averaged over the GPUs that report it: unreported temps serialize as 0
  // (legacyGpuStat.TempC is a plain int), and 0°C is not a real reading
  // (same sentinel convention as performance.js's vram_temp_c > 0).
  const byTs = new Map();
  for (const g of perf.gpu_stats ?? []) {
    const ts = g.timestamp;
    let agg = byTs.get(ts);
    if (!agg) {
      agg = { util: 0, memUsed: 0, memTotal: 0, tempSum: 0, tempN: 0, n: 0 };
      byTs.set(ts, agg);
    }
    agg.util += g.gpu_util_pct ?? 0;
    agg.memUsed += g.mem_used_mb ?? 0;
    agg.memTotal += g.mem_total_mb ?? 0;
    if (g.temp_c > 0) {
      agg.tempSum += g.temp_c;
      agg.tempN += 1;
    }
    agg.n += 1;
  }
  const ticks = [...byTs.entries()].sort((a, b) => new Date(a[0]) - new Date(b[0]));
  for (const [, agg] of ticks) {
    out.gpuUtil.push(agg.n ? agg.util / agg.n : 0);
    out.vramUsed.push(agg.memUsed);
    if (agg.tempN > 0) out.gpuTemp.push(agg.tempSum / agg.tempN);
    if (agg.memTotal) out.vramTotal = agg.memTotal;
  }
  return out;
}

function gb(mb) {
  return (mb / 1024).toFixed(1) + " GB";
}

const lastOf = (arr) => (arr && arr.length > 0 ? arr[arr.length - 1] : null);

// isUnifiedMem reports whether the peer reports one shared RAM/VRAM pool
// (GB10/DGX Spark, Apple Silicon): the GPU total matches the system total.
function isUnifiedMem(ser) {
  return !!(ser.ramTotal && ser.vramTotal &&
    Math.abs(ser.vramTotal - ser.ramTotal) / ser.ramTotal <= 0.05);
}

function peerGenSpeed(stats) {
  const models = stats?.models;
  if (!Array.isArray(models)) return null;
  return models
    .map((m) => m.avg_gen_speed ?? m.tokens_per_second)
    .find((v) => Number.isFinite(v) && v > 0) ?? null;
}

// metricRow renders one labeled hardware bar: label left, tiny trend
// sparkline, value right, then a proportion bar in the metric's hue.
// sparkValues may be null (no trend, e.g. disk) — the bar still renders.
function metricRow(label, valueText, pct, sparkValues, sparkMax, hue, title) {
  const width = Math.max(0, Math.min(pct ?? 0, 100));
  return `<div class="fleet-metric fleet-metric--${hue}" title="${escapeHtml(title)}">
    <div class="fleet-metric-head">
      <span class="fleet-metric-label">${escapeHtml(label)}</span>
      ${sparkSVG(sparkValues, sparkMax)}
      <span class="fleet-metric-value">${escapeHtml(valueText)}</span>
    </div>
    <div class="fleet-bar"><div class="fleet-bar-fill" style="width:${width.toFixed(1)}%"></div></div>
  </div>`;
}

// ── fleet KPI strip (#36) ──────────────────────────────────────────────────

// KPI trend samples, one per poll round, kept at module level so revisiting
// the page continues the trend lines instead of restarting them (sparkDash's
// FleetKpis behavior). 90 samples ≈ 15 minutes at the 10 s poll.
const MAX_KPI_SAMPLES = 90;
const kpiHistory = [];

// fleetSample averages the live peers' latest readings into one fleet KPI
// sample. Memory percentages are pool-based — summed used MB over summed
// total MB — not a mean of per-peer percentages, so a small idle box does
// not dilute a big busy one.
function fleetSample(perPeer) {
  let tempSum = 0, tempN = 0, utilSum = 0, utilN = 0;
  let memUsed = 0, memTotal = 0, vramUsed = 0, vramTotal = 0;
  let decodeSum = 0, decodeN = 0;
  for (const { ser, genSpeed } of perPeer.values()) {
    const temp = lastOf(ser.gpuTemp);
    if (temp != null) { tempSum += temp; tempN++; }
    const util = lastOf(ser.gpuUtil);
    if (util != null) { utilSum += util; utilN++; }
    const ramUsed = lastOf(ser.ramUsed);
    if (ramUsed != null && ser.ramTotal > 0) { memUsed += ramUsed; memTotal += ser.ramTotal; }
    const unified = isUnifiedMem(ser);
    const vram = lastOf(ser.vramUsed);
    // A unified pool is counted once (as RAM); summing it again as VRAM
    // would double the fleet's memory.
    if (vram != null && ser.vramTotal > 0 && !unified) { vramUsed += vram; vramTotal += ser.vramTotal; }
    if (genSpeed != null) { decodeSum += genSpeed; decodeN++; }
  }
  return {
    temp: tempN > 0 ? tempSum / tempN : null,
    util: utilN > 0 ? utilSum / utilN : null,
    memPct: memTotal > 0 ? memUsed / memTotal : null,
    memUsed, memTotal,
    vramPct: vramTotal > 0 ? vramUsed / vramTotal : null,
    vramUsed, vramTotal,
    decode: decodeN > 0 ? decodeSum / decodeN : null,
  };
}

function pushKpiSample(sample) {
  kpiHistory.push(sample);
  if (kpiHistory.length > MAX_KPI_SAMPLES) kpiHistory.shift();
}

// kpiSeries pulls one field out of the sample history for its trend line.
function kpiSeries(pick) {
  return kpiHistory.map(pick).filter((v) => v != null);
}

// kpiChip renders a fleet tile: small uppercase label, big value with a
// small unit suffix, and a soft area chart under it (sparkDash tile style).
function kpiChip(label, value, unit, series, max, hue, title) {
  return `<div class="fleet-kpi fleet-kpi--${hue}"${title ? ` title="${escapeHtml(title)}"` : ""}>
    <div class="fleet-chip-label">${escapeHtml(label)}</div>
    <div class="fleet-chip-value">${escapeHtml(value)}<span class="fleet-kpi-unit">${escapeHtml(unit)}</span></div>
    ${sparkAreaSVG(series, max)}
  </div>`;
}

function renderKpis(kpisEl, sample, liveCount) {
  if (liveCount === 0 ||
    (sample.temp == null && sample.util == null && sample.memPct == null &&
      sample.vramPct == null && sample.decode == null)) {
    kpisEl.style.display = "none";
    kpisEl.innerHTML = "";
    return;
  }
  const chips = [];
  if (sample.temp != null) {
    chips.push(kpiChip("FLEET GPU TEMP", String(Math.round(sample.temp)), "°C", kpiSeries((s) => s.temp), 100, "temp",
      "Average of live peers' latest GPU temperature"));
  }
  if (sample.util != null) {
    chips.push(kpiChip("FLEET GPU UTIL", String(Math.round(sample.util)), "%", kpiSeries((s) => s.util), 100, "util",
      "Average of live peers' latest GPU utilization"));
  }
  if (sample.memPct != null) {
    chips.push(kpiChip("FLEET MEMORY", String(Math.round(sample.memPct * 100)), "%", kpiSeries((s) => s.memPct * 100), 100, "mem",
      `${gb(sample.memUsed)} of ${gb(sample.memTotal)} across live peers`));
  }
  if (sample.vramPct != null) {
    chips.push(kpiChip("FLEET VRAM", String(Math.round(sample.vramPct * 100)), "%", kpiSeries((s) => s.vramPct * 100), 100, "vram",
      `${gb(sample.vramUsed)} of ${gb(sample.vramTotal)} (unified-memory peers counted once)`));
  }
  if (sample.decode != null) {
    chips.push(kpiChip("FLEET DECODE", sample.decode.toFixed(1), "t/s", kpiSeries((s) => s.decode), 0, "decode",
      "Average decode speed of live peers that report one"));
  }
  kpisEl.innerHTML = chips.join("");
  kpisEl.style.display = chips.length > 0 ? "" : "none";
}

// ── health findings (#36) ──────────────────────────────────────────────────

// fleetFindings evaluates the payload-only health rules per live peer (and
// reachability for every peer). Each finding is peer-scoped and links into
// that peer's activity.
function fleetFindings(peers, perPeer) {
  const out = [];
  for (const p of peers) {
    const add = (severity, title, detail) =>
      out.push({ severity, peer: p.id, title, detail: detail || title });
    if (p.status === "unreachable") {
      add("critical", "unreachable", p.error);
      continue;
    }
    if (p.status !== "live") continue;
    const entry = perPeer.get(p.id);
    if (!entry) continue;
    const { ser, unified } = entry;

    const temp = lastOf(ser.gpuTemp);
    if (temp != null && temp >= TEMP_CRIT_C) add("critical", `GPU temp ${Math.round(temp)}°C`);
    else if (temp != null && temp >= TEMP_WARN_C) add("warn", `GPU temp ${Math.round(temp)}°C`);

    const memPct = ser.ramTotal > 0 ? (lastOf(ser.ramUsed) ?? 0) / ser.ramTotal : 0;
    const memSeverity = memPct >= MEM_CRIT ? "critical" : memPct >= MEM_WARN ? "warn" : null;
    if (memSeverity) {
      add(memSeverity, unified ? `memory ${Math.round(memPct * 100)}% used` : `RAM ${Math.round(memPct * 100)}% used`);
    }
    // A unified pool is the same bytes as RAM — reporting it twice would
    // double-flag one condition.
    if (!unified) {
      const vramPct = ser.vramTotal > 0 ? (lastOf(ser.vramUsed) ?? 0) / ser.vramTotal : 0;
      const vramSeverity = vramPct >= MEM_CRIT ? "critical" : vramPct >= MEM_WARN ? "warn" : null;
      if (vramSeverity) add(vramSeverity, `VRAM ${Math.round(vramPct * 100)}% used`);
    }

    if (ser.disk && ser.disk.total > 0) {
      const freePct = ser.disk.free / ser.disk.total;
      const diskSeverity = freePct < DISK_CRIT ? "critical" : freePct < DISK_WARN ? "warn" : null;
      if (diskSeverity) add(diskSeverity, `disk ${Math.round(freePct * 100)}% free`);
    }

    if ((p.loaded_models ?? []).length > 1) {
      add("warn", `${p.loaded_models.length} models loaded`, p.loaded_models.map((m) => m.model).join(", "));
    }
    if (p.catalog?.lastError) {
      add("warn", "catalog error", p.catalog.lastError);
    }
  }
  return out;
}

function renderFindings(findingsEl, findings) {
  if (findings.length === 0) {
    findingsEl.style.display = "none";
    findingsEl.innerHTML = "";
    return;
  }
  findingsEl.innerHTML = findings
    .map((f) => `<a class="fleet-finding fleet-finding--${f.severity}" href="#/activity?peer=${encodeURIComponent(f.peer)}" title="${escapeHtml(f.detail)}">${escapeHtml(f.peer)}: ${escapeHtml(f.title)}</a>`)
    .join("");
  findingsEl.style.display = "";
}

// ── fleet history card (#36 Tier 2) ────────────────────────────────────────

const HISTORY_WINDOWS = [
  { id: "1h", label: "1H" },
  { id: "6h", label: "6H" },
  { id: "24h", label: "24H" },
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
];

// bandSeries folds the history response into per-metric fleet bands: for
// every bucket, the median/min/max across live peers. Dead probes are
// skipped (a down peer's zero gauges are not "cold"); a bucket vanishes
// when no peer was live in it. Zero is valid data for util/memory/rates —
// only temp 0 (unreported) and decode 0 (no model reporting a speed) are
// sentinels and drop out.
function bandSeries(hist, pick) {
  const byTs = new Map();
  for (const p of hist.peers ?? []) {
    for (const s of p.samples ?? []) {
      if (!s.live) continue;
      const v = pick(s);
      if (v == null) continue;
      let arr = byTs.get(s.ts);
      if (!arr) byTs.set(s.ts, (arr = []));
      arr.push(v);
    }
  }
  const ts = [...byTs.keys()].sort((a, b) => a - b);
  return ts.map((t) => {
    const vals = byTs.get(t).sort((a, b) => a - b);
    const mid = Math.floor(vals.length / 2);
    const med = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    return { ts: t, med, min: vals[0], max: vals[vals.length - 1] };
  });
}

// bandSVG draws a median line over a min–max band (sparkDash-style band
// chart). peak pins the scale; 0 scales to the data.
function bandSVG(bands, peak) {
  if (!bands || bands.length < 2) return "";
  const W = 600;
  const H = 110;
  const peakV = peak > 0 ? peak : Math.max(...bands.map((b) => b.max), 1e-9);
  const step = W / (bands.length - 1);
  const y = (v) => H - 10 - (Math.min(v, peakV) / peakV) * (H - 20);
  const band = bands.map((b, i) => `${(i * step).toFixed(1)},${y(b.max).toFixed(1)}`).join(" ") +
    " " + bands.map((b, i) => `${((bands.length - 1 - i) * step).toFixed(1)},${y(bands[bands.length - 1 - i].min).toFixed(1)}`).join(" ");
  const line = bands.map((b, i) => `${(i * step).toFixed(1)},${y(b.med).toFixed(1)}`).join(" ");
  return `
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="fleet-band-svg">
      <polygon class="fleet-band-fill" points="${band}"/>
      <polyline class="fleet-band-line" points="${line}"/>
    </svg>`;
}

function bandCard(title, bands, peak, fmt, hint) {
  const last = bands.length ? bands[bands.length - 1] : null;
  return `<div class="fleet-band"${hint ? ` title="${escapeHtml(hint)}"` : ""}>
    <div class="fleet-band-head">
      <span class="fleet-band-title">${escapeHtml(title)}</span>
      <span class="fleet-band-now">${last ? escapeHtml(fmt(last.med)) : "—"}</span>
    </div>
    ${bandSVG(bands, peak)}
  </div>`;
}

const pctFmt = (v) => Math.round(v) + "%";
const tpsFmt = (v) => v.toFixed(1) + " t/s";

// renderHistory renders the history card: one band chart per metric over
// the selected window's buckets.
function renderHistory(historyEl, gridEl, tabsEl, data, window_, onPick) {
  const tabs = HISTORY_WINDOWS.map((w) =>
    `<button class="ag-window-btn${w.id === window_ ? " ag-window-active" : ""}" data-history-window="${w.id}">${w.label}</button>`
  ).join("");
  tabsEl.innerHTML = tabs;
  tabsEl.querySelectorAll("[data-history-window]").forEach((btn) => {
    btn.addEventListener("click", () => onPick(btn.getAttribute("data-history-window")));
  });

  const hasData = (hist, pick) => bandSeries(hist, pick).length >= 2;
  const charts = [
    ["GPU TEMP", (s) => s.temp_c || null, 100, (v) => Math.round(v) + "°C", "Fleet GPU temperature: median line, min–max band across live peers"],
    ["GPU UTIL", (s) => s.gpu_util, 100, pctFmt, "Fleet GPU utilization across live peers"],
    ["MEMORY", (s) => s.mem_pct, 100, pctFmt, "Fleet system memory use across live peers"],
    ["VRAM", (s) => s.vram_pct, 100, pctFmt, "Fleet VRAM use; unified-memory peers report their pool here"],
    ["DECODE", (s) => s.decode_tps || null, 0, tpsFmt, "Fleet decode speed (t/s) across live peers"],
    ["REQ/MIN", (s) => s.req_per_min, 0, (v) => formatCompact(Math.round(v)), "Requests per minute across live peers"],
    ["ERR/MIN", (s) => s.err_per_min, 0, (v) => formatCompact(Math.round(v)), "HTTP failures per minute across live peers"],
  ].filter(([, pick]) => hasData(data, pick));

  if (charts.length === 0) {
    gridEl.innerHTML = `<p class="stats-table-hint">No fleet history yet — the sampler stores one reading per peer per minute, so charts fill in over time.</p>`;
    return;
  }
  gridEl.innerHTML = charts
    .map(([title, pick, peak, fmt, hint]) => bandCard(title, bandSeries(data, pick), peak, fmt, hint))
    .join("");
}

export function FleetPage() {
  const root = el(`
    <div class="page page-fleet">
      <h2 class="stats-heading">Fleet</h2>
      <p class="fleet-sub" data-sub></p>
      <div class="fleet-totals card" data-totals style="display:none"></div>
      <div class="fleet-kpis card" data-kpis style="display:none"></div>
      <div class="fleet-findings" data-findings style="display:none"></div>
      <div class="fleet-history card" data-history style="display:none">
        <div class="fleet-history-head">
          <span class="fleet-history-title">Fleet history</span>
          <div class="ag-windows" data-history-tabs role="tablist" aria-label="History window"></div>
        </div>
        <div class="fleet-band-grid" data-history-grid></div>
      </div>
      <div class="fleet-grid" data-peers></div>
      <div class="card fleet-empty" data-empty style="display:none">
        <p class="stats-table-hint">No peers configured. Add entries under <code>peers:</code> in the config to see every server in the fleet here.</p>
      </div>
    </div>
  `);

  const subEl = root.querySelector("[data-sub]");
  const totalsEl = root.querySelector("[data-totals]");
  const kpisEl = root.querySelector("[data-kpis]");
  const findingsEl = root.querySelector("[data-findings]");
  const historyEl = root.querySelector("[data-history]");
  const historyGridEl = root.querySelector("[data-history-grid]");
  const historyTabsEl = root.querySelector("[data-history-tabs]");
  const peersEl = root.querySelector("[data-peers]");
  const emptyEl = root.querySelector("[data-empty]");

  let requestID = 0;

  // Previous round's totals for the client-side req/min delta.
  let prevTotals = null;
  let historyWindow = "24h";
  let historyRequestID = 0;
  let historyStarted = false;
  // The card's visibility belongs to the fleet render (no peers configured
  // = nothing to chart); refreshHistory respects that so the 10 s fleet
  // poll and the 60 s history poll cannot fight over it.
  let fleetPeerCount = 0;
  async function refreshHistory() {
    if (fleetPeerCount === 0) return;
    const id = ++historyRequestID;
    try {
      const data = await getFleetHistory(historyWindow);
      if (id !== historyRequestID) return;
      historyEl.style.display = "";
      renderHistory(historyEl, historyGridEl, historyTabsEl, data, historyWindow, pickHistoryWindow);
    } catch (err) {
      if (id !== historyRequestID) return;
      console.error("Failed to load fleet history:", err);
    }
  }
  function pickHistoryWindow(id) {
    if (!HISTORY_WINDOWS.some((w) => w.id === id) || id === historyWindow) return;
    historyWindow = id;
    refreshHistory();
  }

  function statChip(label, value) {
    return `<div class="fleet-chip"><span class="fleet-chip-value">${escapeHtml(value)}</span><span class="fleet-chip-label">${label}</span></div>`;
  }

  // statBox renders one per-peer count box: value on top, tiny label below.
  function statBox(value, label, title) {
    return `<div class="fleet-stat" title="${escapeHtml(title)}"><span class="fleet-stat-value">${escapeHtml(value)}</span><span class="fleet-stat-label">${escapeHtml(label)}</span></div>`;
  }

  function render(data) {
    const peers = data.peers ?? [];
    fleetPeerCount = peers.length;
    emptyEl.style.display = peers.length === 0 ? "" : "none";
    subEl.textContent = `${peers.length} peer${peers.length === 1 ? "" : "s"} · probed ${new Date(data.fetched_at).toLocaleTimeString()}`;

    // Request/token totals cover live llama-swap peers only: a
    // non-llama-swap peer has no stats, and each peer carries its own
    // pricing so costs are never summed. The model chip counts every
    // peer's configured models, since those are shown on every card.
    let live = 0, requests = 0, input = 0, output = 0, cached = 0, errors = 0, models = 0;
    for (const p of peers) {
      models += (p.models ?? []).length;
      if (p.status !== "live") continue;
      live++;
      requests += p.stats?.total_requests ?? 0;
      input += p.stats?.total_input_tokens ?? 0;
      output += p.stats?.total_output_tokens ?? 0;
      cached += p.stats?.total_cache_tokens ?? 0;
      errors += p.stats?.total_http_errors ?? 0;
    }
    if (live > 0) {
      totalsEl.style.display = "";
      // Per-minute request delta needs two rounds apart (>= 30 s): the
      // server caches rounds for a few seconds, so a rapid manual refresh
      // shows a placeholder instead of a bogus huge rate.
      const now = Date.now();
      let reqPerMin = null;
      if (prevTotals && now > prevTotals.at) {
        const dtMin = (now - prevTotals.at) / 60000;
        const delta = requests - prevTotals.requests;
        if (dtMin >= 0.5 && delta >= 0) reqPerMin = delta / dtMin;
      }
      prevTotals = { at: now, requests };
      totalsEl.innerHTML = [
        statChip("Live peers", `${live}/${peers.length}`),
        statChip("Requests", formatCompact(requests)),
        statChip("Input tokens", formatCompact(input)),
        statChip("Output tokens", formatCompact(output)),
        statChip("Cached tokens", formatCompact(cached)),
        statChip("Errors", formatCompact(errors)),
        statChip("Req/min", reqPerMin == null ? "—" : formatCompact(Math.round(reqPerMin))),
        statChip("Configured models", formatCompact(models)),
      ].join("");
    } else {
      totalsEl.style.display = "none";
    }

    if (peers.length === 0) {
      peersEl.innerHTML = "";
      totalsEl.style.display = "none";
      renderKpis(kpisEl, { temp: null, util: null, memPct: null, decode: null }, 0);
      renderFindings(findingsEl, []);
      historyEl.style.display = "none";
      return;
    }

    // One perfSeries per live peer feeds the cards, the fleet KPI sample
    // and the health findings; computing it once keeps the three views in
    // agreement.
    const perPeer = new Map();
    for (const p of peers) {
      if (p.status !== "live") continue;
      const ser = perfSeries(p.performance);
      perPeer.set(p.id, { ser, unified: isUnifiedMem(ser), genSpeed: peerGenSpeed(p.stats) });
    }

    const sample = fleetSample(perPeer);
    pushKpiSample(sample);
    renderKpis(kpisEl, sample, live);
    renderFindings(findingsEl, fleetFindings(peers, perPeer));

    peersEl.innerHTML = peers
      .map((p) => {
        const s = p.stats ?? {};
        const entry = perPeer.get(p.id);
        const genSpeed = entry?.genSpeed ?? null;
        const ser = entry?.ser ?? null;
        const unified = entry?.unified ?? false;

        const modelList = (p.models ?? []).length > 0
          ? `<div class="fleet-models">${(p.models ?? []).slice(0, 8).map((m) => `<span class="fleet-model">${escapeHtml(m)}</span>`).join("")}` +
            (p.models.length > 8 ? `<span class="fleet-model fleet-model-more">+${p.models.length - 8}</span>` : "") + `</div>`
          : `<div class="fleet-models muted">no models</div>`;

        const gpu = p.hardware?.gpus?.length
          ? p.hardware.gpus.map((g) => `${escapeHtml(g.name || g.device || "GPU")}`).join(", ")
          : "";

        const catalog = p.catalog
          ? `<span class="fleet-catalog" title="${escapeHtml(p.catalog.lastError || "")}">catalog: ${escapeHtml(p.catalog.source || "—")}${p.catalog.available ? ` (${p.catalog.available})` : ""}</span>`
          : "";

        const detail = p.status === "live"
          ? `<div class="fleet-stats">
              ${statBox(formatCompact(s.total_requests ?? 0), "req", "Requests")}
              ${statBox(formatCompact(s.total_input_tokens ?? 0), "in tok", "Input tokens")}
              ${statBox(formatCompact(s.total_output_tokens ?? 0), "out tok", "Output tokens")}
              ${statBox(formatCompact(s.total_cache_tokens ?? 0), "cached", "Cached tokens")}
            </div>`
          : p.status === "unreachable"
            ? `<div class="fleet-error">${escapeHtml(p.error || "unreachable")}</div>`
            : `<div class="fleet-error">not a llama-swap — no stats available</div>`;

        // Hardware metric bars (live peers): label left, value right, a
        // proportion bar in the metric's hue, and the recent trend as a
        // tiny inline sparkline. Unified-memory systems fold RAM + VRAM
        // into one MEMORY bar; DISK closes the block when the peer
        // reports its disk.
        let metrics = "";
        if (p.status === "live" && ser) {
          const temp = lastOf(ser.gpuTemp);
          const cpu = lastOf(ser.cpu);
          const gpuUtil = lastOf(ser.gpuUtil);
          const ramUsed = lastOf(ser.ramUsed);
          const vramUsed = lastOf(ser.vramUsed);
          const tempHue = temp == null ? "temp" : temp >= TEMP_CRIT_C ? "crit" : temp >= TEMP_WARN_C ? "warn" : "temp";
          const rows = [];
          if (ser.ramTotal > 0) {
            rows.push(metricRow("MEMORY", `${gb(ramUsed ?? 0)} / ${gb(ser.ramTotal)}`, ((ramUsed ?? 0) / ser.ramTotal) * 100, ser.ramUsed, ser.ramTotal, "mem", unified ? "Unified memory in use" : "System memory in use"));
          }
          if (!unified && ser.vramTotal > 0) {
            rows.push(metricRow("VRAM", `${gb(vramUsed ?? 0)} / ${gb(ser.vramTotal)}`, ((vramUsed ?? 0) / ser.vramTotal) * 100, ser.vramUsed, ser.vramTotal, "vram", "GPU memory in use"));
          }
          if (temp != null) {
            rows.push(metricRow("GPU TEMP", `${Math.round(temp)}°C`, temp, ser.gpuTemp, 100, tempHue, "GPU temperature"));
          }
          if (gpuUtil != null) {
            rows.push(metricRow("GPU", `${Math.round(gpuUtil)}%`, gpuUtil, ser.gpuUtil, 100, "util", "GPU utilization"));
          }
          if (cpu != null) {
            rows.push(metricRow("CPU", `${Math.round(cpu)}%`, cpu, ser.cpu, 100, "cpu", "CPU utilization"));
          }
          if (ser.disk && ser.disk.total > 0) {
            rows.push(metricRow("DISK", `${gb(ser.disk.free)} free`, (ser.disk.free / ser.disk.total) * 100, null, 0, "disk", "Disk space free"));
          }
          metrics = `<div class="fleet-metrics">${rows.join("")}</div>`;
        }

        // Decode headline: the peer's big number, sparkDash-style.
        const decode = p.status === "live" && genSpeed != null
          ? `<div class="fleet-decode">
              <div class="fleet-decode-num">${escapeHtml(genSpeed.toFixed(1))}<span class="fleet-decode-unit">tok/s</span></div>
              <div class="fleet-chip-label">Decode</div>
            </div>`
          : "";

        // Loaded models with their process state. Each chip drills into the
        // peer's request history (#36); the peer-local model id matches the
        // activity row's stored model_id.
        const loaded = (p.loaded_models ?? []);
        const loadedLine = p.status === "live"
          ? (loaded.length > 0
            ? `<div class="fleet-loaded"><span class="fleet-loaded-label">Loaded:</span>${loaded
                .map((m) => `<a class="fleet-loaded-model" title="${escapeHtml(m.state)} — view requests" href="#/activity?peer=${encodeURIComponent(p.id)}&model=${encodeURIComponent(m.model)}">${escapeHtml(m.model)}</a>`)
                .join("")}</div>`
            : `<div class="fleet-loaded muted">No model loaded</div>`)
          : "";

        return `
          <div class="card fleet-peer fleet-peer--${p.status}">
            <div class="fleet-peer-head">
              <span class="fleet-dot fleet-dot--${p.status}" title="${escapeHtml(p.status)}"></span>
              ${p.url
                ? `<a class="fleet-id" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer" title="Open ${escapeHtml(p.id)}'s dashboard (${escapeHtml(p.url)})">${escapeHtml(p.id)}</a>`
                : `<span class="fleet-id">${escapeHtml(p.id)}</span>`}
              <span class="fleet-status fleet-status--${p.status}" title="${escapeHtml(p.status)}">${STATUS_LABEL[p.status] || escapeHtml(p.status)}</span>
              ${p.version ? `<span class="fleet-version">${escapeHtml(p.version)}</span>` : ""}
              <a class="fleet-activity-link" href="#/activity?peer=${encodeURIComponent(p.id)}" title="View this peer's request history">Activity</a>
            </div>
            ${detail}
            ${metrics}
            ${(decode || loadedLine) ? `<div class="fleet-foot">${decode}${loadedLine}</div>` : ""}
            ${gpu ? `<div class="fleet-gpu">${gpu}</div>` : ""}
            ${catalog}
            ${modelList}
          </div>`;
      })
      .join("");
  }

  async function refresh() {
    const id = ++requestID;
    try {
      const data = await getFleet();
      if (id !== requestID) return;
      render(data);
      // First successful fleet round also seeds the history card (the 60 s
      // timer covers the rest; by now render() has set fleetPeerCount).
      if (!historyStarted) {
        historyStarted = true;
        refreshHistory();
      }
    } catch (err) {
      if (id !== requestID) return;
      console.error("Failed to load fleet status:", err);
      subEl.textContent = "Fleet status unavailable — retrying.";
      emptyEl.style.display = "none";
      peersEl.innerHTML = `<div class="card fleet-error">Failed to load fleet status.</div>`;
    }
  }

  const timer = setInterval(refresh, POLL_MS);
  // History buckets are minutes wide; a 60 s cadence is enough.
  const historyTimer = setInterval(refreshHistory, 60000);
  const subs = [
    connectionState.subscribe((state) => {
      if (state === "connected") refresh();
    }),
  ];

  refresh();

  return {
    el: root,
    refresh,
    destroy() {
      clearInterval(timer);
      clearInterval(historyTimer);
      cleanupAll(subs);
    },
  };
}
