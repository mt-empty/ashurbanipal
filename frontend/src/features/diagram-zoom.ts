import { $, disableEnds } from "../core/dom.js";
import { hasModKey } from "../core/platform.js";
import type { PlacedDiagramBox } from "../lib/diagram-layout.js";
import type { DrawnDiagram } from "./diagram-draw.js";

// ---- schema diagram: zoom and pan. The browser's own scroller does the
// panning, so a trackpad and the scrollbars work; zoom only scales what is
// drawn in it. ----

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 2;
const ZOOM_STEP = 1.25;
// A large schema opens at a size its names can be read at, not shrunk to fit.
const OPENING_ZOOM_MIN = 0.6;
// The least zoom a table that was searched for is shown at.
const FOUND_ZOOM_MIN = 0.8;
// Pointer travel, in px, that makes a press a drag and not a click.
const DRAG_START = 4;

const scroller = $("diagram-scroll");
const zoomOut = $<HTMLButtonElement>("diagram-zoom-out");
const zoomIn = $<HTMLButtonElement>("diagram-zoom-in");
const zoomFit = $<HTMLButtonElement>("diagram-zoom-fit");

let drawing: DrawnDiagram | null = null;
let zoom = 1;

// Keeps the diagram point under (atX, atY), measured from the scroller's corner, where it is.
function zoomTo(wanted: number, atX = scroller.clientWidth / 2, atY = scroller.clientHeight / 2): void {
  if (!drawing) return;
  const { frame, stage, layout } = drawing;
  const before = frame.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  const pointX = (box.left + atX - before.left) / zoom;
  const pointY = (box.top + atY - before.top) / zoom;
  zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, wanted));
  frame.style.width = `${layout.width * zoom}px`;
  frame.style.height = `${layout.height * zoom}px`;
  stage.style.transform = `scale(${zoom})`;
  // Read again: a diagram smaller than the scroller is centred, so its corner moves too.
  const after = frame.getBoundingClientRect();
  scroller.scrollLeft += after.left + pointX * zoom - (box.left + atX);
  scroller.scrollTop += after.top + pointY * zoom - (box.top + atY);
  disableEnds(zoomOut, zoomIn, { atStart: zoom <= ZOOM_MIN, atEnd: zoom >= ZOOM_MAX });
}

function fitZoom(): number {
  if (!drawing) return 1;
  const { width, height } = drawing.layout;
  return Math.min(1, scroller.clientWidth / width, scroller.clientHeight / height);
}

/** Takes a newly drawn schema diagram, or null while there is none, and sets its opening zoom. */
export function setZoomedDiagram(next: DrawnDiagram | null): void {
  drawing = next;
  for (const b of [zoomOut, zoomIn, zoomFit]) b.disabled = next === null;
  if (!next) return;
  zoomTo(Math.max(OPENING_ZOOM_MIN, fitZoom()));
  scroller.scrollTo(0, 0);
}

// Around the selected table while it is on the screen, so that zooming never loses it.
function zoomBy(factor: number): void {
  const table = scroller.querySelector(".dg-table.selected");
  if (table) {
    const box = scroller.getBoundingClientRect();
    const at = table.getBoundingClientRect();
    const x = (at.left + at.right) / 2 - box.left;
    const y = (at.top + at.bottom) / 2 - box.top;
    if (x >= 0 && x <= scroller.clientWidth && y >= 0 && y <= scroller.clientHeight) {
      zoomTo(zoom * factor, x, y);
      // Near an edge, the table grows past it.
      table.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
  }
  zoomTo(zoom * factor);
}

/** Scrolls the schema diagram so that `box` is in the middle, or as near as its edges allow. */
export function centreDiagramOn(box: PlacedDiagramBox): void {
  scroller.scrollTo(
    (box.x + box.width / 2) * zoom - scroller.clientWidth / 2,
    (box.y + box.height / 2) * zoom - scroller.clientHeight / 2,
  );
}

/** Shows a table that was searched for: in the middle, and large enough to read. */
export function showFoundDiagramBox(box: PlacedDiagramBox): void {
  if (zoom < FOUND_ZOOM_MIN) zoomTo(FOUND_ZOOM_MIN);
  centreDiagramOn(box);
}

zoomOut.onclick = () => zoomBy(1 / ZOOM_STEP);
zoomIn.onclick = () => zoomBy(ZOOM_STEP);
zoomFit.onclick = () => zoomTo(fitZoom());

// Not passive: a trackpad pinch arrives as Ctrl + wheel, and would zoom the whole page.
scroller.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey && !hasModKey(e)) return;
    e.preventDefault();
    const box = scroller.getBoundingClientRect();
    zoomTo(zoom * Math.exp(-e.deltaY * 0.004), e.clientX - box.left, e.clientY - box.top);
  },
  { passive: false },
);

// Touch already pans a scroller. The pointer is captured only once it has
// moved, so a plain click still reaches the table under it.
let drag: { x: number; y: number; left: number; top: number } | null = null;
let dragged = false;
scroller.onpointerdown = (e) => {
  dragged = false;
  if (e.pointerType === "touch" || e.button !== 0) return;
  // A press on a scrollbar is the browser's.
  const box = scroller.getBoundingClientRect();
  if (e.clientX - box.left >= scroller.clientWidth || e.clientY - box.top >= scroller.clientHeight) return;
  drag = { x: e.clientX, y: e.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
};
scroller.onpointermove = (e) => {
  if (!drag) return;
  // Released outside the scroller, before the pointer was captured.
  if ((e.buttons & 1) === 0) {
    endDrag();
    return;
  }
  const [dx, dy] = [e.clientX - drag.x, e.clientY - drag.y];
  if (!dragged) {
    if (Math.hypot(dx, dy) < DRAG_START) return;
    dragged = true;
    scroller.setPointerCapture(e.pointerId);
    scroller.classList.add("dragging");
  }
  scroller.scrollLeft = drag.left - dx;
  scroller.scrollTop = drag.top - dy;
};
const endDrag = (): void => {
  drag = null;
  scroller.classList.remove("dragging");
};
scroller.onpointerup = endDrag;
scroller.onpointercancel = endDrag;
// The click that ends a drag selects and clears nothing.
scroller.addEventListener(
  "click",
  (e) => {
    if (!dragged) return;
    dragged = false;
    // A drag that ended off the page has no click; a key press (detail 0) is not it.
    if (e.detail === 0) return;
    e.stopPropagation();
    e.preventDefault();
  },
  { capture: true },
);
// The browser would otherwise drag a box's link as a URL.
scroller.ondragstart = (e) => e.preventDefault();
