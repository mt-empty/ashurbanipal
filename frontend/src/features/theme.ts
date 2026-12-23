import { $ } from "../core/dom.js";
import { writeStored } from "../core/storage.js";

const THEME_KEY = "ashurbanipal_theme";

// ==== Theme ====
// A device preference, not view state, so it has its own storage key outside UI_KEY (which mirrors
// to the URL). The page follows the system until a click picks the other theme; index.html's inline
// <script> applies a saved choice before first paint.
type Theme = "light" | "dark";
const root = document.documentElement;
const toggle = $("theme-toggle");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const systemTheme = (): Theme => (systemDark.matches ? "dark" : "light");

function currentTheme(): Theme {
  const chosen = root.dataset.theme;
  return chosen === "light" || chosen === "dark" ? chosen : systemTheme();
}

function syncToggle(): void {
  toggle.setAttribute("aria-pressed", String(currentTheme() === "dark"));
}

function applyChoice(choice: string | null): void {
  if (choice === "light" || choice === "dark") root.dataset.theme = choice;
  else delete root.dataset.theme;
  syncToggle();
}

toggle.onclick = () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  const choice = next === systemTheme() ? null : next;
  applyChoice(choice);
  writeStored(THEME_KEY, choice);
};
systemDark.addEventListener("change", syncToggle);
// Another tab's choice; a cleared store has no key.
window.addEventListener("storage", (e) => {
  if (e.key === THEME_KEY || e.key === null) applyChoice(e.newValue);
});
syncToggle();
