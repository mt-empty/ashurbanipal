import { el, isComposing } from "../core/dom.js";
import type { KeyDescription } from "../lib/column-key.js";
import { keyIcon } from "./column-parts.js";

export interface Suggestion {
  label: string;
  insert: string;
  // Right-aligned beside the label: a type, a row count, or the reason a row is blocked.
  note?: string;
  // A small badge after the note (`foreign key`, `indexed`).
  tag?: string;
  // A column's key icon before the label; null draws the empty slot.
  key?: KeyDescription | null;
  // The row shows greyed and cannot be taken.
  blocked?: boolean;
  // Accepting it goes straight on to the next part, with no space after it (an object key's `->`).
  continues?: boolean;
}

interface SuggestOptions {
  input: HTMLInputElement | HTMLTextAreaElement;
  popup: HTMLElement;
  list: HTMLElement;
  // Prefix of the option ids, so each field's aria-activedescendant is unique.
  idPrefix: string;
  // Called with the chosen row and the text before the word it completes; the
  // caller writes the value and decides what to suggest next.
  accept: (suggestion: Suggestion, head: string) => void;
  // Runs once the popup is visible, for positioning it.
  place?: () => void;
  // A muted line above the rows, for a list that needs to say where it comes from.
  heading?: HTMLElement;
}

export interface SuggestList {
  show(matches: Suggestion[], head: string, heading?: string): void;
  close(): void;
  // Bumped on every show and close, so a slow lookup can tell its text has changed.
  token(): number;
}

// A listbox of suggestions under a text field. It opens with no row
// highlighted; the arrow keys move a highlight, Enter accepts only a
// highlighted row so it still submits otherwise, Escape and a click elsewhere
// close it. Tab accepts the highlighted row, or the first unblocked one once
// the user has typed; until then, and with Shift, it leaves the field as usual.
// The field keeps focus throughout.
export function createSuggestList(opts: SuggestOptions): SuggestList {
  const { input, popup, list, idPrefix } = opts;
  let matches: Suggestion[] = [];
  let index = -1; // highlighted row, -1 = none
  let head = ""; // text before the word being completed
  let token = 0;
  let typed = false; // since the field got focus, by key or by accepting a row

  const close = (): void => {
    token++;
    matches = [];
    index = -1;
    head = "";
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    popup.hidden = true;
  };

  const accept = (i: number): void => {
    if (!matches[i] || matches[i].blocked) return;
    typed = true;
    opts.accept(matches[i], head);
  };

  const render = (): void => {
    list.replaceChildren(
      ...matches.map((suggestion, i) => {
        const btn = el("button");
        btn.type = "button";
        const text = [suggestion.label, suggestion.note, suggestion.key?.label, suggestion.tag].filter(Boolean);
        btn.title = text.join(" · "); // long values are cut off with an ellipsis
        if (suggestion.key !== undefined) btn.appendChild(keyIcon(suggestion.key));
        const name = el("span", "sg-label", suggestion.label);
        btn.appendChild(name);
        if (suggestion.note || suggestion.tag) {
          const note = el("span", "sg-note", suggestion.note ?? "");
          if (suggestion.tag) {
            const tag = el("span", "sg-tag", suggestion.tag);
            note.appendChild(tag);
          }
          btn.appendChild(note);
        }
        if (suggestion.blocked) btn.setAttribute("aria-disabled", "true");
        btn.className = i === index ? "active" : "";
        btn.id = `${idPrefix}-${i}`;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(i === index));
        // Keeps focus (and the caret) in the field — otherwise the button
        // would steal focus, firing its blur handler and closing this
        // popup before its own click handler runs.
        btn.onmousedown = (e) => e.preventDefault();
        btn.onclick = () => accept(i);
        return btn;
      }),
    );
    // Arrow-key moves change .active without mouse involvement, so the
    // list has to scroll itself.
    list.children[index]?.scrollIntoView({ block: "nearest" });
    if (index >= 0) input.setAttribute("aria-activedescendant", `${idPrefix}-${index}`);
    else input.removeAttribute("aria-activedescendant");
  };

  const field: HTMLElement = input; // one addEventListener overload, not the union of two
  field.addEventListener("keydown", (e: KeyboardEvent) => {
    if (matches.length === 0 || isComposing(e)) return;
    const count = matches.length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      index = (index + 1) % count;
      render();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      index = index <= 0 ? count - 1 : index - 1;
      render();
    } else if (e.key === "Enter" && index >= 0) {
      e.preventDefault();
      accept(index);
    } else if (e.key === "Tab" && !e.shiftKey) {
      const row = index >= 0 ? index : typed ? matches.findIndex((m) => !m.blocked) : -1;
      if (row < 0) {
        // Before focus moves: the list's own buttons would be the next Tab stop, and they hide on blur.
        close();
        return;
      }
      e.preventDefault();
      accept(row);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  field.addEventListener("input", () => {
    typed = true;
  });
  field.addEventListener("blur", () => {
    typed = false;
    close();
  });
  // addEventListener, not `document.onpointerdown =`: the single IDL slot on
  // document is shared global state any other module could silently overwrite
  // (frontend-style-guide.md §3).
  document.addEventListener("pointerdown", (e) => {
    if (matches.length > 0 && !input.contains(e.target as Node) && !popup.contains(e.target as Node)) close();
  });

  return {
    show(next, nextHead, heading) {
      matches = next;
      head = nextHead;
      if (opts.heading) {
        opts.heading.textContent = heading ?? "";
        opts.heading.hidden = !heading;
      }
      index = -1;
      render();
      popup.hidden = false;
      opts.place?.();
      input.setAttribute("aria-expanded", "true");
    },
    close,
    token: () => token,
  };
}
