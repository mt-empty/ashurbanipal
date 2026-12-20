import { clearPrefetched, onProtocolSkew } from "../core/api.js";
import "../features/api-reference.js";
import "../features/copy-menu.js";
import { $, reportError } from "../core/dom.js";
import { applyStoredSort, initState, state, tableNameInView } from "../core/state.js";
import { startAutoRefresh } from "../features/auto-refresh.js";
import { resetColumnWidths } from "../features/column-widths.js";
import "../features/filter-highlight.js";
import "../features/join-dialog.js";
import { clearForeignKeyCache } from "../features/diagram.js";
import { clearCommonValueCache } from "../features/filter-ui.js";
import { clearJoinCatalog } from "../features/join-catalog.js";
import { loadSchemas, loadSources } from "../features/scope-select.js";
import { startSiblings } from "../features/siblings.js";
import { loadTables } from "../features/table-chips.js";
import { noteStartupSettled } from "../features/view-history.js";
import "../features/sticky-header.js";
import { clearReferencedByCache } from "../features/referenced-by.js";
import { clearStructureCache, openStructure } from "../features/structure.js";
import { expireTableMeta } from "../features/table-meta.js";
import { showBootFallbackNote } from "../features/view-notice.js";
import { opensWithStoredSort, prefetchStartup } from "./boot-prefetch.js";
import { loadData } from "./controller.js";
import { registerLoadData } from "./reload.js";
import { focusTable, moveFocusToTable } from "./table-focus.js";
import "../features/theme.js";
import "../features/mod-hints.js";

// Entry point: wiring only. Restore state (storage, then URL layered over
// it), register the reload seam so feature modules can reach loadData
// without importing controller.ts, wire the toolbar buttons and the
// payload dialog, then kick off the bootstrap sequence. All render
// orchestration lives in controller.ts.
initState();
prefetchStartup();
registerLoadData(loadData);

// loadData() and the sibling fetches run unawaited and their own try/catch
// covers only the fetch, so a render-phase throw would otherwise vanish.
// Console only — the #error banner is for user-actionable failures, which a
// sibling refresh is not.
window.addEventListener("unhandledrejection", (ev) => {
  console.error("ashurbanipal: unhandled promise rejection", ev.reason);
});

// Protocol-skew banner: api.ts flags a version mismatch on the first
// /tables response; this owns the DOM it shows in.
onProtocolSkew((message) => {
  $("protocol-warning-text").textContent = message;
  $("protocol-warning").hidden = false;
  $<HTMLButtonElement>("protocol-warning-dismiss").onclick = () => {
    moveFocusToTable($("protocol-warning"));
    $("protocol-warning").hidden = true;
  };
});

// Buttons, not `#id` links: the URL's fragment holds the view.
$("skip-to-filter").onclick = () => $("filter").focus();
$("skip-to-rows").onclick = () => focusTable();
$("skip-to-pages").onclick = () => $($<HTMLButtonElement>("next").disabled ? "prev" : "next").focus();

$("structure-btn").onclick = openStructure;

$<HTMLButtonElement>("prev").onclick = () => {
  state.offset = Math.max(0, state.offset - state.limit);
  loadData({ resetScroll: false, reason: "page" });
};
$<HTMLButtonElement>("next").onclick = () => {
  state.offset += state.limit;
  loadData({ resetScroll: false, askNextPage: true, reason: "page" });
};
// resetScroll: false — an in-place re-fetch of the current view; highlightNew
// tints any row that wasn't in the previous result.
$<HTMLButtonElement>("refresh").onclick = () => {
  const btn = $<HTMLButtonElement>("refresh");
  clearStructureCache();
  clearForeignKeyCache();
  clearCommonValueCache();
  clearReferencedByCache();
  expireTableMeta();
  clearJoinCatalog();
  resetColumnWidths();
  // Guaranteed one rotation even on a few-ms fetch; the timer (not
  // animationend, which never fires under prefers-reduced-motion) clears it.
  btn.classList.add("spinning");
  setTimeout(() => btn.classList.remove("spinning"), 500);
  loadData({ resetScroll: false, highlightNew: true, reason: "refresh" });
};

// Bootstrap-only order (a source switch reruns the last two alone): the source,
// then the schema, are fixed before the next step uses an answer; every request
// is already sent ahead (boot-prefetch.ts). The fallback
// note waits for loadTables' first load; #tables' markup aria-busy (on the list,
// not <main>, so live regions still announce) clears once all of it settles.
loadSources()
  .then(loadSchemas)
  .then((current) => {
    // A source switch during start-up runs its own table load.
    if (!current) return;
    // Applied once the scope the sort is stored under is pinned.
    if (opensWithStoredSort()) applyStoredSort(tableNameInView());
    return loadTables({ replaceHistory: true, reason: "boot" });
  })
  .catch(reportError)
  .finally(() => {
    clearPrefetched("boot");
    noteStartupSettled();
    try {
      showBootFallbackNote();
    } finally {
      $("tables").removeAttribute("aria-busy");
    }
  });
startSiblings();
startAutoRefresh();
