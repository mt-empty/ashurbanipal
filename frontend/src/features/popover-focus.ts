import { focusTable } from "../bootstrap/table-focus.js";

// Focus inside a pop-up when it closes goes back to the button that opened it,
// unless the user has already moved on: a click on another field closes the
// pop-up too, and that field must keep the focus it just got.

/** Returns focus to `opener()`, or to the table if it is gone, when `pop` closes with focus in it. */
export function returnFocusOnClose(pop: HTMLElement, opener: () => HTMLElement | null): void {
  let hadFocus = false;
  pop.addEventListener("beforetoggle", (e) => {
    if ((e as ToggleEvent).newState === "closed") hadFocus = pop.contains(document.activeElement);
  });
  pop.addEventListener("toggle", (e) => {
    if ((e as ToggleEvent).newState !== "closed" || !hadFocus) return;
    const at = document.activeElement;
    if (at !== document.body && !pop.contains(at)) return;
    const to = opener();
    if (to) to.focus({ preventScroll: true });
    else focusTable({ preventScroll: true });
  });
}
