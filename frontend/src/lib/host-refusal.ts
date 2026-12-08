// A response without x-ashurbanipal-protocol came from the host's server or a
// proxy, not a port (every port response carries it, spec/protocol.md §2): a
// 4xx refused the request, most often for its length; a 5xx may be a proxy
// that gave up waiting while the port still worked.

export const HOST_REFUSED = "host_refused";

// The request line's target, the part a server's length limit counts. The
// URL is already percent-encoded, so its length is its byte count.
export function requestTargetBytes(sent: string): number {
  const url = new URL(sent, "http://host.invalid");
  return url.pathname.length + url.search.length;
}

export function formatKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

// The size given is the URL's alone; a server's limit also counts headers and cookies.
export function hostRefusalMessage(status: number, bytes: number): string {
  const size = `its URL is ${formatKB(bytes)}`;
  if (status === 414 || status === 431) {
    return `The host's server refused this request as too long (${size}). Ask the host to raise its request size limit.`;
  }
  if (status >= 500) return `A proxy or the host's server answered (${status}) instead of Ashurbanipal.`;
  // Tomcat and actix-web refuse a long URL with a plain 400.
  const maybe = status === 400 || status === 413 ? ` It may be too long (${size}).` : "";
  return `The host's server refused this request (${status}) before Ashurbanipal saw it.${maybe}`;
}
