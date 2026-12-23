// Activity page: server-backed stats summary, window graphs + diagnostics,
// and the paginated activity table with in-flight requests. Ported from
// routes/Activity.svelte + #1435's ActivityView.
import { el, cleanupAll } from "../dom.js";
import { activityRevision, getActivityStats } from "../api.js";
import { connectionState } from "../theme.js";
import { ActivityStats } from "../components/activityStats.js";
import { ActivityGraphs, graphSectionsHidden } from "../components/activityGraphs.js";
import { ActivityTable } from "../components/activityTable.js";

// SSE-driven refreshes are throttled to one per second.
const REFRESH_THROTTLE_MS = 1000;

// hashScope reads this page's filter params out of the route hash
// (e.g. "#/activity?peer=box-a&model=m1"), as sent by the fleet page's
// drill-down links. Empty values mean unfiltered. The router remounts the
// page whenever the hash path changes, so params are read once at mount.
function hashScope() {
  const raw = location.hash.split("?")[1] || "";
  const query = new URLSearchParams(raw);
  return {
    peer: query.get("peer") || "",
    model: query.get("model") || "",
  };
}

export function ActivityPage() {
  const scope = hashScope();
  const stats = ActivityStats();
  const graphs = ActivityGraphs({ peer: scope.peer });
  const table = ActivityTable({
    showModel: true,
    showPagination: true,
    storagePrefix: "activity",
    model: scope.model,
    peer: scope.peer,
  });

  const root = el(`
    <div class="page page-activity">
      <div class="activity-stats-wrap" data-stats></div>
      <div data-graphs></div>
      <div data-table></div>
    </div>
  `);
  root.querySelector("[data-stats]").appendChild(stats.el);
  root.querySelector("[data-graphs]").appendChild(graphs.el);
  root.querySelector("[data-table]").appendChild(table.el);

  let refreshTimer = null;
  let lastRefresh = 0;
  let requestID = 0;

  async function refreshStats() {
    const id = ++requestID;
    try {
      // Stats stay unfiltered: the cards describe all recorded activity, not
      // the current table view.
      const activityStats = await getActivityStats();
      if (id !== requestID) return;
      stats.setStats(activityStats);
    } catch (error) {
      console.error("Failed to refresh activity stats:", error);
    }
  }

  function scheduleRefresh() {
    if (refreshTimer !== null) return;
    const wait = Math.max(0, REFRESH_THROTTLE_MS - (Date.now() - lastRefresh));
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      lastRefresh = Date.now();
      table.refresh();
      refreshStats();
      // Graph scans are window-wide; skip them for a hidden tab.
      if (!document.hidden) graphs.refresh();
    }, wait);
  }

  let seenRevision = activityRevision.get();
  // The graphs card's show/hide menu also gates the stats card's speed
  // histograms ("Speed histograms" entry).
  const applySectionVisibility = () => {
    const hidden = new Set(graphSectionsHidden.get());
    const histograms = stats.el.querySelector(".activity-histograms");
    if (histograms) histograms.style.display = hidden.has("histograms") ? "none" : "";
  };
  const subs = [
    activityRevision.subscribe((revision) => {
      // New activity only changes what page 1 shows; skip refreshes while the
      // user browses older pages.
      if (revision === seenRevision) return;
      seenRevision = revision;
      scheduleRefresh();
    }),
    connectionState.subscribe((state) => {
      if (state === "connected") {
        table.refresh();
        refreshStats();
        if (!document.hidden) graphs.refresh();
      }
    }),
    graphSectionsHidden.subscribe(applySectionVisibility),
  ];

  applySectionVisibility();
  refreshStats();

  return {
    el: root,
    destroy() {
      cleanupAll(subs);
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      stats.destroy();
      graphs.destroy();
      table.destroy();
    },
  };
}
