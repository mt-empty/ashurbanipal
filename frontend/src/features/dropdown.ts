import { $, el, isComposing, menuLine } from "../core/dom.js";
import { fuzzyFilter } from "../lib/fuzzy.js";
import { stepIndex } from "../lib/list-keys.js";
import { returnFocusOnClose } from "./popover-focus.js";

// A button that opens a menu of rows, each a label on the left and a note on
// the right; a row with a `blocked` note stays visible, greyed, and cannot be
// picked. One shared popover (inside the join dialog, so the dialog's inert
// backdrop does not cover it) serves every dropdown.
export interface DropdownOption {
  value: string;
  label: string;
  // Right-aligned: the type, or the reason a row cannot be picked.
  note?: string;
  // A small badge after the label.
  tag?: { text: string; title: string };
  blocked?: boolean;
  // A line above the row, parting it from the rows before; a search leaves it out.
  lineAbove?: boolean;
}

export interface DropdownOptions {
  ariaLabel: string;
  // A function is called whenever the menu opens or refreshes, so it shows what is known by then.
  options: DropdownOption[] | (() => DropdownOption[]);
  value: string;
  // Shown on the button when nothing is picked.
  placeholder: string;
  // Shown on the button instead of the picked option's label.
  display?: string;
  mono?: boolean;
  // A search box above the rows narrows them by fuzzy match as the user types.
  searchable?: boolean;
  // Shown in place of the rows when there are none to search.
  empty?: () => string;
  // The menu is as wide as its button or its text, for rows of a character or two.
  narrow?: boolean;
  onPick: (value: string) => void;
}

const pop = (): HTMLElement => $("dd-pop");
let anchor: HTMLElement | null = null;
let current: DropdownOptions | null = null;

// The aria-label of the dropdown last opened, so a form that re-renders can put focus back on it.
export function lastDropdownLabel(): string {
  return current?.ariaLabel ?? "";
}

function closeMenu(): void {
  if (pop().matches(":popover-open")) pop().hidePopover();
}

const optionsOf = (opts: DropdownOptions): DropdownOption[] =>
  typeof opts.options === "function" ? opts.options() : opts.options;

// The open menu's options, read once when it opens or is reattached so typing only filters them.
let rows: DropdownOption[] = [];
const built = new WeakMap<HTMLButtonElement, DropdownOptions>();

// Redraws the open menu from its current options, on the button now carrying its label, so it keeps its
// place and search text when the form behind it is redrawn or its options change; a control that is gone closes it.
export function reattachOpenMenu(root: ParentNode): void {
  if (!current || !pop().matches(":popover-open")) return;
  const next = root.querySelector<HTMLButtonElement>(`button[aria-label="${CSS.escape(current.ariaLabel)}"]`);
  const opts = next && built.get(next);
  if (!next || !opts) {
    closeMenu();
    return;
  }
  const focused = document.activeElement;
  const row = focused?.closest<HTMLElement>("#dd-pop .dd-row")?.dataset.value;
  if (anchor) anchor.style.anchorName = "";
  anchor = next;
  current = opts;
  next.style.anchorName = "--dd-anchor";
  search().hidden = !opts.searchable;
  rows = optionsOf(opts);
  renderRows(search().value);
  if (focused !== search() || !opts.searchable) focusMenu(row);
}

const search = (): HTMLInputElement => $<HTMLInputElement>("dd-pop-search");

function renderRows(query: string): void {
  const list = $("dd-pop-list");
  const opts = current as DropdownOptions;
  const shown = query.trim() ? fuzzyFilter(query, rows, (o) => o.label) : rows;
  list.replaceChildren(
    ...shown.flatMap((o) => {
      const row = el("button");
      row.type = "button";
      row.className = "dd-row";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(o.value === opts.value));
      row.dataset.value = o.value;
      const name = el("span");
      name.textContent = o.label;
      if (o.tag) {
        const tag = el("span", "dd-tag", o.tag.text);
        tag.title = o.tag.title;
        name.append(" ", tag);
      }
      row.appendChild(name);
      if (o.note) {
        const note = el("span", "dd-note", o.note);
        row.appendChild(note);
      }
      if (o.blocked) {
        row.setAttribute("aria-disabled", "true");
        row.classList.add("blocked");
      }
      row.onclick = () => {
        if (o.blocked) return;
        closeMenu();
        opts.onPick(o.value);
      };
      return o.lineAbove && !query.trim() ? [menuLine(), row] : [row];
    }),
  );
  if (shown.length === 0) {
    const none = el("p", "dd-none", query.trim() ? `Nothing matches ${query.trim()}.` : opts.empty?.());
    list.appendChild(none);
  }
}

const pickable = (): HTMLElement[] => [...pop().querySelectorAll<HTMLElement>(".dd-row:not(.blocked)")];

// Where the keys start: the best match of a search, else the row picked before.
const startRow = (): HTMLElement | undefined =>
  (search().value.trim() ? undefined : pickable().find((r) => r.ariaSelected === "true")) ?? pickable()[0];

// Keeps focus in the open menu, on the row with `value` if it is there. The menu
// itself takes it while it has no rows, so a form redrawn behind it doesn't.
function focusMenu(value?: string): void {
  const row = value === undefined ? undefined : pickable().find((r) => r.dataset.value === value);
  (row ?? (search().hidden ? (startRow() ?? pop()) : search())).focus();
}

function open(button: HTMLButtonElement, opts: DropdownOptions): void {
  if (anchor) anchor.style.anchorName = "";
  anchor = button;
  current = opts;
  button.style.anchorName = "--dd-anchor";
  const list = $("dd-pop-list");
  list.setAttribute("aria-label", opts.ariaLabel);
  const box = search();
  box.hidden = !opts.searchable;
  box.value = "";
  box.setAttribute("aria-label", `search: ${opts.ariaLabel}`);
  pop().classList.toggle("narrow", opts.narrow === true);
  rows = optionsOf(opts);
  renderRows("");
  pop().showPopover();
  startRow()?.scrollIntoView({ block: "nearest" });
  focusMenu();
}

export function createDropdown(opts: DropdownOptions): HTMLButtonElement {
  const button = el("button");
  button.type = "button";
  button.className = `dd${opts.mono ? " mono" : ""}`;
  button.setAttribute("aria-label", opts.ariaLabel);
  button.setAttribute("aria-haspopup", "listbox");
  // A menu built on demand names its button through `display`.
  const picked = typeof opts.options === "function" ? undefined : opts.options.find((o) => o.value === opts.value);
  const text = opts.display ?? picked?.label ?? opts.placeholder;
  button.textContent = `${text} ▾`;
  if (!picked && opts.display === undefined) button.classList.add("empty");
  button.onclick = () => open(button, opts);
  built.set(button, opts);
  return button;
}

search().addEventListener("input", () => {
  if (current) renderRows(search().value);
});
search().addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.key !== "Enter" || isComposing(e)) return;
  e.preventDefault();
  startRow()?.click();
});

// Arrow keys move through the rows, up from the first row back to the search
// box; typing on a row goes to the search box, but Space picks the row. The popover itself handles
// Escape and light dismiss.
pop().addEventListener("keydown", (e: KeyboardEvent) => {
  const box = search();
  if (e.key === " " && e.target !== box) return;
  if (!box.hidden && e.target !== box && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    box.focus();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = pickable();
  if (rows.length === 0) return;
  e.preventDefault();
  const at = rows.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown" && at === -1) {
    startRow()?.focus();
    return;
  }
  if (e.key === "ArrowUp" && at === 0 && !box.hidden) {
    box.focus();
    return;
  }
  rows[stepIndex(at, rows.length, e.key === "ArrowDown" ? 1 : -1)].focus();
});
pop().addEventListener("toggle", (e) => {
  if ((e as ToggleEvent).newState === "closed" && anchor) anchor.style.anchorName = "";
});
returnFocusOnClose(pop(), () => anchor);
