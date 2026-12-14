// The page keeps its view in the URL fragment, which the browser never sends:
// a long filter can then never make the host's server refuse the page itself.

export const VIEW_KEYS = ["table", "source", "schema", "join", "filter", "sort", "order", "limit", "offset"];

const VIEW_KEY_RE = new RegExp(`(^|&)(${VIEW_KEYS.join("|")})=`);

// The view a fragment names. An empty one names the bare view; one with no
// view key, such as `#note`, is an anchor: null.
export function viewQuery(raw: string): URLSearchParams | null {
  const text = raw.replace(/^#/, "");
  if (text === "") return new URLSearchParams();
  return VIEW_KEY_RE.test(text) ? new URLSearchParams(text) : null;
}

// The page URL for a view query: this path, the view in the fragment. View keys
// left in the query string are dropped, so a reload never sends them to the host.
export function viewUrl(pathname: string, search: string, query: string): string {
  const rest = new URLSearchParams(search);
  for (const key of VIEW_KEYS) rest.delete(key);
  const restText = rest.toString();
  return `${pathname}${restText ? `?${restText}` : ""}#${query}`;
}
