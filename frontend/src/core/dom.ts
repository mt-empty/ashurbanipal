// Throws on a miss: every id here is in the co-shipped static markup, so a
// null is a markup/build bug to surface, not a branch every caller must
// carry.
export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`no element with id ${id}`);
  return el as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

// The line in a menu between its likely rows and the rest.
export function menuLine(): HTMLElement {
  const line = el("div", "menu-line");
  line.setAttribute("role", "presentation");
  return line;
}

// Same policy as $, for a selector against a freshly-cloned <template> or a
// known-present subtree.
export function qs<T extends Element>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`no element matches ${selector}`);
  return el;
}

// An open modal makes the rest of the page inert, live regions included, so a
// message about a control in a dialog goes to that dialog's own line.
export function setStatus(text: string, near?: Element): void {
  const line = near?.closest("dialog")?.querySelector(".dialog-status") ?? $("status");
  line.textContent = text;
}

// The only writers of #error, so there is one place to look for what can
// surface a message in the error banner and what clears it again. A
// non-Error thrown value falls back to String() rather than rendering a
// bare "undefined".
export function reportError(e: unknown): void {
  $("error").textContent = e instanceof Error ? e.message : String(e);
}

export function clearError(): void {
  $("error").textContent = "";
}

export function populateSelect(select: HTMLSelectElement, values: string[], selected: string): void {
  select.replaceChildren(
    ...values.map((v) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      return opt;
    }),
  );
  select.value = selected;
}

// Runs `update` behind a cross-fade; resolves once it has run. Only the old page is captured, so
// its picture fades out over the live new one, which takes clicks at once: the browser gives none
// to anything a running transition has captured.
// A transition the next one interrupts is skipped and its `ready` rejects with an AbortError,
// though `update` still runs, so that rejection is expected and dropped. An error `update`
// throws also rejects `finished`; it is dropped there because the returned promise carries it.
export function viewTransition(update: () => void): Promise<void> {
  const root = document.documentElement.style;
  root.viewTransitionName = "";
  const transition = document.startViewTransition(() => {
    root.viewTransitionName = "none";
    update();
  });
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
  return transition.updateCallbackDone;
}

// Previous and next buttons at either end of a list: a disabled button drops focus, so it moves to the other one.
export function disableEnds(
  prev: HTMLButtonElement,
  next: HTMLButtonElement,
  ends: { atStart: boolean; atEnd: boolean },
): void {
  const focused = document.activeElement;
  prev.disabled = ends.atStart;
  next.disabled = ends.atEnd;
  if (focused === next && next.disabled) prev.focus();
  if (focused === prev && prev.disabled) next.focus();
}

// A key that belongs to an input method (choosing a Japanese or Chinese word), not to the page.
// Safari ends the composition before its last keydown, so only the old 229 code marks that one.
export function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

// Flashes `glyph` on `el`, then restores whatever glyph was resting there.
// The resting value is recorded on dataset.rest the first time only, so a
// re-click mid-flash restores the real glyph rather than the transient one.
export function flashIcon(el: HTMLElement, glyph: string): void {
  if (el.dataset.rest === undefined) el.dataset.rest = el.textContent ?? "";
  const rest = el.dataset.rest ?? "";
  el.textContent = glyph;
  setTimeout(() => {
    el.textContent = rest;
  }, 800);
}

// execCommand is the only way a script edit joins the field's native undo
// history, but it types into whatever has focus, so it runs only once the
// field holds it. On touch screens a focus during a tap can flash the
// on-screen keyboard, so an unfocused field there just gets its value set.
export function replaceFieldText(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  if (field.value === text) return;
  const prior = document.activeElement;
  if (prior !== field && matchMedia("(pointer: coarse)").matches) {
    field.value = text;
    return;
  }
  field.focus({ preventScroll: true });
  if (document.activeElement !== field) {
    field.value = text;
    return;
  }
  field.select();
  let ok = false;
  try {
    ok = text === "" ? document.execCommand("delete") : document.execCommand("insertText", false, text);
  } catch {
    ok = false;
  }
  if (!ok || field.value !== text) field.value = text;
  if (prior === field) return;
  if (prior instanceof HTMLElement && prior !== document.body) prior.focus({ preventScroll: true });
  else field.blur();
}

// ---- per-cell copy (Clipboard API) ----
export async function copyText(text: string, btn: HTMLElement): Promise<void> {
  const mark = btn.querySelector<HTMLElement>(".copy-icon") ?? btn;
  let glyph = "✓";
  // Emptied first, so copying twice announces twice.
  setStatus("", btn);
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
    } else {
      // Clipboard API needs a secure context (https/localhost); fall back
      // for plain-http. A modal dialog makes the body inert, and an inert
      // textarea can't be selected, so it goes inside the open dialog.
      const ta = document.createElement("textarea");
      ta.value = text;
      (btn.closest("dialog") ?? document.body).appendChild(ta);
      // select() moves focus into the textarea, and removing it drops focus to the body.
      const focused = document.activeElement;
      ta.select();
      const copied = document.execCommand("copy");
      ta.remove();
      if (focused instanceof HTMLElement) focused.focus();
      if (!copied) {
        console.warn("ashurbanipal: copy to clipboard failed (execCommand)");
        glyph = "✗";
      }
    }
  } catch (e) {
    // writeText() rejects when the document isn't focused or the permission
    // is denied — the ✗ glyph alone gives no clue which.
    console.warn("ashurbanipal: copy to clipboard failed", e);
    glyph = "✗";
  }
  flashIcon(mark, glyph);
  setStatus(glyph === "✓" ? "copied" : "copy failed", btn);
}
