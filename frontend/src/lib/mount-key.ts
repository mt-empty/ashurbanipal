// ==== Mount-scoped storage keys ====
// Services behind one origin (reverse-proxy path prefixes) share one
// localStorage, so state about a service's data is keyed by the viewer's mount.

// Trailing slashes stripped so /x/ and /x agree.
export function mountOfPath(pathname: string): string {
  return pathname.replace(/\/+$/, "");
}

// A name never holds ":" and a mount is empty or starts with "/", so two keys never collide.
export function storageKeyForMount(name: string, mount: string): string {
  return `${name}:${mount}`;
}
