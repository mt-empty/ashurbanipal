package ashurbanipal

import (
	"fmt"
	"strings"
)

// Limits bounds what one request can ask of the database. Router replaces a
// zero field with its default, so a host sets only the fields it cares about.
type Limits struct {
	// DefaultPageSize is the rows per page when the request gives no limit.
	// Default 50.
	DefaultPageSize int
	// MaxPageSize is the most rows a page can have; a larger limit is lowered
	// to it. Default 100, which a value below 1 also means.
	MaxPageSize int
	// QueryTimeoutSecs is how long one query may run. Default 5. Router doesn't
	// apply it: pass it to each source's constructor.
	QueryTimeoutSecs int
}

func defaultLimits() Limits {
	return Limits{DefaultPageSize: 50, MaxPageSize: 100, QueryTimeoutSecs: 5}
}

// effectiveQueryTimeoutSecs falls back to the default below 1 s: 0 would
// disable a server-side timeout, and a negative one would fail every query
// (spec/protocol.md §6).
func effectiveQueryTimeoutSecs(secs int) int {
	if secs < 1 {
		return defaultLimits().QueryTimeoutSecs
	}
	return secs
}

// WithDefaults fills zero fields from the protocol defaults, and a MaxPageSize
// or QueryTimeoutSecs below 1.
func (l Limits) WithDefaults() Limits {
	d := defaultLimits()
	if l.DefaultPageSize == 0 {
		l.DefaultPageSize = d.DefaultPageSize
	}
	if l.MaxPageSize < 1 {
		l.MaxPageSize = d.MaxPageSize
	}
	l.QueryTimeoutSecs = effectiveQueryTimeoutSecs(l.QueryTimeoutSecs)
	return l
}

// Instance names this instance. Labels are opaque host strings: echoed,
// never parsed or acted on (`spec/protocol.md` §4).
type Instance struct {
	// Name is the service's name. An empty one makes the whole Instance ignored.
	Name string `json:"name"`
	// Label says which copy of the service this is. An empty one makes the
	// whole Instance ignored.
	Label string `json:"label"`
}

// Sibling is another service the UI lists, with a link and an optional health
// check.
type Sibling struct {
	// Name is the service's name.
	Name string
	// Label says which copy of the service this is; empty means unset. A
	// sibling whose name and label both match Config.Instance is this instance.
	Label string
	// BaseURL is where the service is reached, scheme included.
	BaseURL string
	// HealthPath is the path to request for the health check, starting with
	// "/"; empty means the sibling is listed but never checked. It is joined
	// to the scheme and host of BaseURL, dropping any path there.
	HealthPath string
}

// Config is everything a host can configure. The zero value is a disabled
// viewer (`spec/protocol.md` §4).
type Config struct {
	// Enabled turns the viewer on.
	Enabled bool
	// BasePath is where the viewer is mounted; empty means "/__ashurbanipal".
	// It must not be the root.
	BasePath string
	// Limits holds the page sizes and the query timeout.
	Limits Limits
	// Instance is this instance's own name and label, as /api/siblings
	// reports them.
	Instance *Instance
	// Siblings lists other services to show in the UI.
	Siblings []Sibling
	// AllowedHosts holds "name" or "name:port" entries; empty turns the
	// Host check off (spec/protocol.md §3.1).
	AllowedHosts []string
	// DisablePageCompression sends the UI page uncompressed whatever
	// Accept-Encoding says (spec/protocol.md §5.1).
	DisablePageCompression bool
}

// IsEnabled reports whether the viewer is on.
func (c Config) IsEnabled() bool {
	return c.Enabled
}

// siblingsView is the sibling config after spec/protocol.md §5.6's
// corrections, which never reject it: each one is reported in Warnings.
type siblingsView struct {
	Instance *Instance
	Siblings []Sibling
	Warnings []string
}

func (c Config) siblingsView() siblingsView {
	v := siblingsView{Instance: c.Instance, Siblings: c.Siblings}
	if v.Instance != nil && (v.Instance.Name == "" || v.Instance.Label == "") {
		v.Warnings = append(v.Warnings, "instance needs a non-empty name and label; ignored")
		v.Instance = nil
	}
	copies := map[[2]string]int{}
	for _, s := range c.Siblings {
		key := [2]string{s.Name, s.Label}
		copies[key]++
		if copies[key] != 2 {
			continue
		}
		if s.Label == "" {
			v.Warnings = append(v.Warnings, fmt.Sprintf("two siblings share the name %q and no label", s.Name))
		} else {
			v.Warnings = append(v.Warnings, fmt.Sprintf("two siblings share the name %q and the label %q", s.Name, s.Label))
		}
	}
	return v
}

// isInstance reports whether s is this instance's own entry, which is
// reported healthy without a health check: it is serving the response.
func (v siblingsView) isInstance(s Sibling) bool {
	return v.Instance != nil && s.Name == v.Instance.Name && s.Label == v.Instance.Label
}

// basePath has no trailing slash, and panics on a root mount, which would
// take / and /api/... from the host (spec/protocol.md §3).
func (c Config) basePath() string {
	if c.BasePath == "" {
		return "/__ashurbanipal"
	}
	base := strings.TrimRight(c.BasePath, "/")
	if base == "" {
		panic("ashurbanipal: BasePath must not be the root: it would take / and /api/... from the host app (spec/protocol.md §3)")
	}
	return base
}
