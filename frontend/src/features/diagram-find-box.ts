import { isComposing } from "../core/dom.js";
import { findDiagramTables } from "../lib/diagram-find.js";
import type { DiagramTableName } from "../lib/diagram-graph.js";
import { stepIndex } from "../lib/list-keys.js";

// ---- schema diagram: a box to find a table with. Typing goes to the first
// match, Enter to the next. What "going to" a table means is the caller's to say. ----

export interface DiagramFindBox {
  /** Sets the tables the box searches. Text typed while they were loading is searched now. */
  setTables: (tables: readonly DiagramTableName[]) => void;
  clear: () => void;
}

/** Makes `input` find tables, with `count` saying which match it is at. `goTo` gets null when nothing matches. */
export function createDiagramFindBox(
  input: HTMLInputElement,
  count: HTMLElement,
  goTo: (t: DiagramTableName | null) => void,
): DiagramFindBox {
  let findable: readonly DiagramTableName[] = [];
  let matches: number[] = [];
  let matchAt = 0;

  const goToMatch = (at: number): void => {
    matchAt = at;
    count.textContent = input.value.trim() === "" ? "" : matches.length ? `${at + 1} of ${matches.length}` : "no match";
    goTo(findable[matches[at]] ?? null);
  };
  const search = (): void => {
    matches = findDiagramTables(findable, input.value);
    goToMatch(0);
  };

  input.oninput = search;
  input.onkeydown = (e) => {
    if (e.key !== "Enter" || isComposing(e)) return;
    e.preventDefault();
    if (matches.length) goToMatch(stepIndex(matchAt, matches.length, e.shiftKey ? -1 : 1));
  };

  const forget = (): void => {
    matches = [];
    count.textContent = "";
  };
  return {
    setTables: (tables) => {
      findable = tables;
      forget();
      if (tables.length && input.value.trim() !== "") search();
    },
    clear: () => {
      input.value = "";
      forget();
    },
  };
}
