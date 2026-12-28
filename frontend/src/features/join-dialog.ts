import { loadData } from "../bootstrap/reload.js";
import { $, el, reportError } from "../core/dom.js";
import {
  clearJoin,
  joinInView,
  joinRequest,
  persist,
  refFor,
  scopeSettled,
  startOf,
  state,
  viewIsShown,
} from "../core/state.js";
import type { JoinDef } from "../core/types.js";
import { type Draft, defToDraft, draftToDef, newDraft } from "../lib/join-draft.js";
import { printJoin } from "../lib/join-dsl.js";
import { tokenizeJoinText } from "../lib/join-tokens.js";
import { mountJoinForm } from "./join-form.js";
import { deleteSavedJoin, prepareSaveJoin, renderSavedChips, savedJoinFor } from "./join-saved.js";
import { draftText, mountJoinSql } from "./join-sql.js";
import { listedTableNames } from "./table-chips.js";
import { openTableUnfiltered } from "./view-history.js";

// The join overlay: one JoinDef edited in a form (the SQL text mode builds on
// the same dialog). Show result applies it and closes; the server's answer to a
// bad join comes back through openJoinDialog's `error`.
const dialog = $<HTMLDialogElement>("join-dialog");
const formMode = $<HTMLInputElement>("join-mode-form");
const sqlMode = $<HTMLInputElement>("join-mode-sql");
const runBtn = $<HTMLButtonElement>("join-run");
let mode: "form" | "sql" = "form";

// A new join starts from the table in view, in its own schema.
function startDraft(): Draft {
  const start = startOf(state.view);
  return newDraft(start?.table ?? "", start?.schema);
}
// The form as it was when SQL took over. A half-finished form prints as text
// that does not parse; until that text is edited, Form goes back to this draft.
let handoff: { text: string; draft: Draft } | null = null;
const untouched = (): boolean => handoff !== null && sql.text() === handoff.text;

// Why the SQL text does not parse, or "".
function problem(): string {
  if (mode === "form") return "";
  const result = sql.text().trim() ? sql.parse() : null;
  return result && "error" in result ? `Line ${result.error.line}: ${result.error.message}` : "";
}

function refresh(): void {
  const bad = problem();
  runBtn.disabled = bad !== "" || (mode === "sql" && sql.text().trim() === "");
  if (mode === "form") {
    $("join-preview").replaceChildren(...coloured(draftText(form.draft())));
    return;
  }
  const back = untouched();
  $("join-sql-error").textContent = back ? "" : bad;
  formMode.disabled = bad !== "" && !back;
  $("join-sql-tip").hidden = bad === "" || back;
}

function coloured(text: string): Node[] {
  return tokenizeJoinText(text).map((t) => {
    const span = el("span", t.kind === "keyword" ? "t-keyword" : "", text.slice(t.start, t.end));
    return span;
  });
}

const showError = (message: string): void => {
  $("join-error").textContent = message;
};
// A message from the server or a failed save stays until the user changes something.
const clearError = (e: Event): void => {
  if (!(e.target as HTMLElement).closest("#join-run")) showError("");
};
dialog.addEventListener("input", clearError);
dialog.addEventListener("click", clearError);

const form = mountJoinForm($("join-form"), refresh);
const sql = mountJoinSql(refresh);

function setMode(next: "form" | "sql"): void {
  mode = next;
  formMode.checked = next === "form";
  sqlMode.checked = next === "sql";
  $("join-form-pane").hidden = next !== "form";
  $("join-sql-pane").hidden = next !== "sql";
  formMode.disabled = false;
  $("join-sql-tip").hidden = true;
}

// The name of the saved join being edited, so a new name renames it.
let editingSaved: string | undefined;
// The join last run from here, until the database accepts it. If it fails, the dialog reopens with it.
let pending: { text: string; name: string; replacing?: string } | undefined;

export const isPendingJoin = (text: string): boolean => pending?.text === text;

// `def` is the join to edit, by default the one in view; `fresh` starts from
// the table in view instead. `focusName` is the `Save…` chip, which only wants
// the name field.
export function openJoinDialog(
  opts: { error?: string; def?: JoinDef; fresh?: boolean; focusName?: boolean } = {},
): void {
  // Its tables are named in the scope, so it waits until the lists answer.
  if (!scopeSettled()) return;
  // Reopened while its join was loading: the server's answer must not replace what is being typed.
  if (opts.error !== undefined && dialog.open) {
    showError(opts.error);
    return;
  }
  const def = opts.fresh ? undefined : (opts.def ?? joinInView()?.def);
  const text = def && printJoin(def);
  const failed = text !== undefined && pending?.text === text ? pending : undefined;
  const saved = text === undefined ? undefined : savedJoinFor(text)?.name;
  editingSaved = failed ? failed.replacing : saved;
  $<HTMLInputElement>("join-name").value = failed?.name ?? saved ?? "";
  $("join-delete").hidden = editingSaved === undefined;
  form.setDraft(def ? defToDraft(def) : startDraft());
  handoff = null;
  setMode("form");
  $("join-sql-error").textContent = "";
  refresh();
  showError(opts.error ?? "");
  if (!dialog.open) dialog.showModal();
  // Past the Form / SQL switch, to the first thing to fill in.
  if (opts.focusName) $("join-name").focus();
  else $("join-form").querySelector("button")?.focus();
}

export function refreshSavedChips(): void {
  renderSavedChips({
    open: applyJoin,
    edit: () => openJoinDialog(),
    startNew: () => openJoinDialog({ fresh: true }),
    saveCurrent: () => openJoinDialog({ focusName: true }),
  });
}

export function applyJoin(def: JoinDef): void {
  loadData({ next: joinRequest(def) });
}

export function switchToLeftJoin(): void {
  const def = joinInView()?.def;
  if (def) applyJoin({ ...def, joins: def.joins.map((j) => ({ ...j, type: "left" })) });
}

$<HTMLFormElement>("join-foot").onsubmit = (e) => {
  e.preventDefault();
  const result = mode === "sql" ? sql.parse() : draftToDef(form.draft());
  if ("error" in result) {
    showError(typeof result.error === "string" ? result.error : problem());
    return;
  }
  // Saved as the view will print it, so the saved chip matches the view.
  const req = joinRequest(result.def);
  const { text } = req.view;
  const name = $<HTMLInputElement>("join-name").value.trim();
  const prepared = name === "" ? undefined : prepareSaveJoin(name, text, editingSaved);
  if (prepared && "error" in prepared) return showError(prepared.error);
  let onAccepted: (() => void) | undefined;
  pending = undefined;
  // The database already accepted the join on screen; any other is saved once it does.
  if (viewIsShown() && joinInView()?.text === text) {
    const failure = prepared?.save() ?? null;
    if (failure !== null) return showError(failure);
  } else {
    const mine = { text, name, replacing: editingSaved };
    pending = mine;
    onAccepted = () => {
      // A slow join can answer after a newer one was run.
      if (pending === mine) pending = undefined;
      if (!prepared) return;
      const failure = prepared.save();
      refreshSavedChips();
      if (failure !== null) reportError(failure);
    };
  }
  committed = true;
  dialog.close();
  loadData({ next: req, onAccepted });
};
// Set by Show result, whose join is already loading when the close event arrives.
let committed = false;
// A join from a link or history that the server refused has never been shown;
// closing its dialog any other way opens its start table instead.
dialog.addEventListener("close", () => {
  if (committed) {
    committed = false;
    return;
  }
  pending = undefined;
  if (joinInView() && !viewIsShown()) {
    // The server may have refused the join for its schema; only a listed one is switched to.
    const start = startOf(state.view);
    if (start?.schema !== undefined && state.schemas.includes(start.schema)) {
      openTableUnfiltered(refFor(start));
      return;
    }
    clearJoin(listedTableNames()[0] ?? null);
    persist();
    loadData({ replaceHistory: true });
  }
});
// A history step replaces the view the dialog was built on; its own close handling would act on the new one.
window.addEventListener("popstate", () => {
  if (!dialog.open) return;
  pending = undefined;
  committed = true;
  dialog.close();
});
$("join-delete").onclick = () => {
  if (editingSaved !== undefined) deleteSavedJoin(editingSaved);
  dialog.close();
  refreshSavedChips();
};
formMode.onclick = () => {
  if (mode === "form") return;
  if (handoff && untouched()) form.setDraft(handoff.draft);
  else {
    const parsed = sql.text().trim() ? sql.parse() : null;
    if (parsed && "error" in parsed) {
      sqlMode.checked = true;
      return;
    }
    form.setDraft(parsed ? defToDraft(parsed.def) : startDraft());
  }
  setMode("form");
  refresh();
};
sqlMode.onclick = (e) => {
  if (mode === "sql") return;
  handoff = { text: draftText(form.draft()), draft: form.draft() };
  sql.setText(handoff.text);
  setMode("sql");
  refresh();
  // An arrow key that picks SQL leaves focus on the switch. Its click has no detail; WebKit gives it no :focus-visible.
  if (e.detail > 0) $("join-sql").focus();
};
$("join-btn").onclick = () => openJoinDialog();
$("join-edit-btn").onclick = () => openJoinDialog();
