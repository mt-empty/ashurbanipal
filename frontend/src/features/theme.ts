import { $ } from "../core/dom.js";
import { writeStored } from "../core/storage.js";

const THEME_KEY = "ashurbanipal_theme";

// ==== Theme ====
// A device display preference, not view state — deliberately kept out of
// `state`/UI_KEY (which mirror to the URL) and given its own localStorage
// key. The page follows the system until a click picks the other theme, and
// follows it again once a click returns to the system's. Which icon shows and
// which color-scheme applies are both pure CSS (see styles.css); this writes
// the choice and keeps the button's state. The inline <script> in <head>
// applies a saved choice before first paint, so there's no flash on load.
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
