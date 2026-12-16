// The key that turns a click into "open more" here: ⌘ on a Mac, Ctrl elsewhere.
// navigator.userAgentData is Chromium-only; navigator.platform is deprecated but
// still filled by every engine. On a Mac, Ctrl-click is a context-menu click and
// never fires click, so only metaKey can carry the gesture there.
const platform =
  (navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData?.platform || navigator.platform;

export const isMac = /mac|iphone|ipad/i.test(platform);

export const modKeyLabel = isMac ? "⌘" : "Ctrl";
export const shiftKeyLabel = isMac ? "⇧" : "Shift";

export function hasModKey(e: MouseEvent | KeyboardEvent): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}
