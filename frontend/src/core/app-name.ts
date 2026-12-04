import { $ } from "./dom.js";
import type { SiblingInstance } from "./types.js";

const PRODUCT_NAME = "Ashurbanipal";

// The host's own service, from /api/siblings' optional `instance`.
let instance: SiblingInstance | null = null;
let viewTitle: string | null = null;

function render(): void {
  // The label tells apart tabs open on the same service in different places.
  const full = instance ? `${instance.name} (${instance.label})` : PRODUCT_NAME;
  const header = $("app-name");
  header.textContent = instance?.name ?? PRODUCT_NAME;
  header.title = instance ? full : "";
  document.title = viewTitle ? `${viewTitle} — ${full}` : full;
}

export function setServiceInstance(next: SiblingInstance | null): void {
  if (next?.name === instance?.name && next?.label === instance?.label) return;
  instance = next;
  render();
}

export function setViewTitle(title: string | null): void {
  viewTitle = title;
  render();
}
