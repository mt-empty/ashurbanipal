// Where a key press leads in a list of `count` rows, from row `at` (-1 for none).

/** The next (`by` 1) or previous (-1) row, wrapping at both ends. */
export function stepIndex(at: number, count: number, by: 1 | -1): number {
  if (by === 1) return (at + 1) % count;
  return (at <= 0 ? count : at) - 1;
}

/** The next name after `at` that starts with `letter`, ignoring case and wrapping; -1 when none does. */
export function nextStartingWith(names: readonly string[], letter: string, at: number): number {
  const wanted = letter.toLowerCase();
  for (let i = 1; i <= names.length; i++) {
    const index = (at + i) % names.length;
    if (names[index].toLowerCase().startsWith(wanted)) return index;
  }
  return -1;
}
