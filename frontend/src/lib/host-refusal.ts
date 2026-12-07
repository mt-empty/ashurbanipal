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

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const MAX_DETAIL = 120;
const SIZE_WORDS = /too (large|long|big)|exceed|limit/i;

// The line of a refusal page that says why, e.g. Tomcat's "Request header is
// too large": one about size if any, else the first that says more than the
// status. Null when there is none.
export function refusalDetail(status: number, body: string): string | null {
  const text = body
    .slice(0, 8192)
    .replace(/<(head|script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(p|h[1-6]|div|li|tr|br|hr|title)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    });
  const lines = text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l && !l.includes(String(status)));
  const line = lines.find((l) => SIZE_WORDS.test(l)) ?? lines[0];
  if (line === undefined) return null;
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}

// The size given is the URL's alone; a server's limit also counts headers and cookies.
export function hostRefusalMessage(status: number, bytes: number, body: string): string {
  const size = `its URL is ${formatKB(bytes)}`;
  if (status === 414 || status === 431) {
    return `The host's server refused this request as too long (${size}). Ask the host to raise its request size limit.`;
  }
  const detail = refusalDetail(status, body);
  const said = detail ? ` It said: ${detail}` : "";
  if (status >= 500) return `A proxy or the host's server answered (${status}) instead of Ashurbanipal.${said}`;
  // Tomcat and actix-web refuse a long URL with a plain 400.
  const maybe = status === 400 || status === 413 ? ` It may be too long (${size}).` : "";
  return `The host's server refused this request (${status}) before Ashurbanipal saw it.${maybe}${said}`;
}
