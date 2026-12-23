// Host-provided configuration is fail-closed (`spec/protocol.md` §4).

/** Bounds on what one request can ask of the database. */
export interface Limits {
  /** Rows per page when the request gives no `limit`. Default 50. */
  defaultPageSize?: number;
  /** The most rows a page can have; a larger `limit` is lowered to it. Default 100; below 1 means the default. */
  maxPageSize?: number;
  /** How long one query may run, in seconds. Default 5; below 1 means the default. */
  queryTimeoutSecs?: number;
}

export interface ResolvedLimits {
  defaultPageSize: number;
  maxPageSize: number;
  queryTimeoutSecs: number;
}

const DEFAULT_LIMITS: ResolvedLimits = {
  defaultPageSize: 50,
  maxPageSize: 100,
  queryTimeoutSecs: 5,
};

export function withDefaults(limits: Limits | undefined): ResolvedLimits {
  const timeout = limits?.queryTimeoutSecs;
  const maxPageSize = limits?.maxPageSize;
  return {
    defaultPageSize: limits?.defaultPageSize ?? DEFAULT_LIMITS.defaultPageSize,
    maxPageSize: maxPageSize !== undefined && maxPageSize >= 1 ? maxPageSize : DEFAULT_LIMITS.maxPageSize,
    // Below 1 s falls back to the default: 0 would disable the engine's statement timeout (`spec/protocol.md` §6).
    queryTimeoutSecs: timeout !== undefined && timeout >= 1 ? timeout : DEFAULT_LIMITS.queryTimeoutSecs,
  };
}

/** This instance's own name and label. Labels are opaque host strings: echoed, never parsed or acted on (`spec/protocol.md` §4). */
export interface Instance {
  /** The service's name. An empty one makes the whole `instance` ignored. */
  name: string;
  /** Which copy of the service this is. An empty one makes the whole `instance` ignored. */
  label: string;
}

/** Another service the UI lists, with a link and an optional health check. */
export interface Sibling {
  /** The service's name. */
  name: string;
  /** Which copy of the service this is. A sibling whose name and label both match {@link Config.instance} is this instance. */
  label?: string;
  /** Where the service is reached, scheme included. */
  baseUrl: string;
  /**
   * The path to request for the health check, starting with `/`; absent or empty means the sibling is listed but never
   * checked. It is joined to the scheme and host of `baseUrl`, dropping any path there.
   */
  healthPath?: string;
}

/** Everything a host can configure. An empty object is a disabled viewer. */
export interface Config {
  /** Turns the viewer on. Only a real `true` does; fail-closed unless the host enables it (`spec/protocol.md` §4). */
  enabled?: boolean;
  /** Where the viewer is mounted; undefined means "/__ashurbanipal". It must not be the root (spec/protocol.md §3). */
  basePath?: string;
  /** Page sizes and the query timeout. */
  limits?: Limits;
  /** This instance's own name and label, as `/api/siblings` reports them. */
  instance?: Instance;
  /** Other services to list in the UI. */
  siblings?: Sibling[];
  /** `Host` headers the viewer answers to, as `name` or `name:port`; absent or empty turns the Host check off (spec/protocol.md §3.1). */
  allowedHosts?: string[];
  /** Sends the UI page uncompressed whatever `Accept-Encoding` says (`spec/protocol.md` §5.1). Only a real `true` turns compression off. */
  disablePageCompression?: boolean;
}

/** Whether the viewer is on. */
export function isEnabled(config: Config): boolean {
  // A JavaScript host can pass any value; only a real `true` enables, so `"false"` stays disabled.
  return config?.enabled === true;
}

export function basePath(config: Config): string {
  return config.basePath && config.basePath.length > 0 ? config.basePath : "/__ashurbanipal";
}

/** The sibling config after spec/protocol.md §5.6's corrections, which never reject it: each one is reported in `warnings`. */
export interface SiblingsView {
  instance?: Instance;
  siblings: Sibling[];
  warnings: string[];
}

export function siblingsView(config: Config): SiblingsView {
  const warnings: string[] = [];
  // Config may come from parsed JSON, so the types are checked, not assumed.
  const nonEmpty = (v: unknown) => typeof v === "string" && v !== "";
  let { instance } = config;
  if (instance && (!nonEmpty(instance.name) || !nonEmpty(instance.label))) {
    warnings.push("instance needs a non-empty name and label; ignored");
    instance = undefined;
  }
  const copies = new Map<string, number>();
  const siblings = (config.siblings ?? []).map((sibling) => {
    let s = sibling;
    if (s.label !== undefined && !nonEmpty(s.label)) {
      warnings.push(`sibling ${JSON.stringify(s.name)} has an empty or non-string label; treated as unlabelled`);
      const { label: _dropped, ...rest } = s;
      s = rest;
    }
    const key = JSON.stringify([s.name, s.label ?? null]);
    const n = (copies.get(key) ?? 0) + 1;
    copies.set(key, n);
    if (n === 2) {
      warnings.push(
        s.label === undefined
          ? `two siblings share the name ${JSON.stringify(s.name)} and no label`
          : `two siblings share the name ${JSON.stringify(s.name)} and the label ${JSON.stringify(s.label)}`,
      );
    }
    return s;
  });
  return { ...(instance && { instance }), siblings, warnings };
}

/** Whether `s` is this instance's own entry, which is reported healthy without a health check: it is serving the response. */
export function isInstance(instance: Instance | undefined, s: Sibling): boolean {
  return instance !== undefined && s.name === instance.name && s.label === instance.label;
}
