// A pop-up whose content changes while it is open keeps the size it has, so
// a click inside it never makes it jump: it can grow, never shrink. Each open
// releases the hold, so it starts at its natural size.

/** Holds `pop`'s current size as its minimum, if it is open. */
export function holdSize(pop: HTMLElement): void {
  if (!pop.matches(":popover-open")) return;
  // The used size, in the box that min-height and min-width apply to.
  const { height, width } = getComputedStyle(pop);
  pop.style.minHeight = height;
  pop.style.minWidth = width;
}

/** Lets `pop` size to its content again. */
export function releaseSize(pop: HTMLElement): void {
  pop.style.minHeight = "";
  pop.style.minWidth = "";
}
