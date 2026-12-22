package ashurbanipal

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const (
	protocolHeader = "x-ashurbanipal-protocol"
	// protocolVersion is bumped only for non-additive wire changes (spec/protocol.md §7).
	protocolVersion = "1"
)

// NamedSource pairs a DbSource with the name a request's "source" query
// param selects it by (spec/protocol.md §1's "Resolved source" rules).
// Order matters: the first entry in the slice passed to Router is the
// default a request with no "source" param resolves to, and api/sources
// (§5.8) lists names in that same order.
type NamedSource struct {
	Name   string
	Source DbSource
}

// viewerAPIPaths are the fifteen API routes, relative to the mount
// (spec/protocol.md §3).
var viewerAPIPaths = []string{
	"/api/sources",
	"/api/schemas",
	"/api/tables",
	"/api/table-counts",
	"/api/tables/data",
	"/api/tables/common-values",
	"/api/tables/referenced-by",
	"/api/tables/structure",
	"/api/tables/join",
	"/api/tables/count",
	"/api/tables/join/count",
	"/api/tables/value-counts",
	"/api/tables/join/value-counts",
	"/api/foreign-keys",
	"/api/siblings",
}

// Paths lists the viewer's exact paths for cfg, nil when disabled. Register
// Router's handler on each of them rather than on a "{mount}/" subtree, so
// every other path under the mount keeps reaching the host's own routes and
// 404 (spec/protocol.md §3).
func Paths(cfg Config) []string {
	if !cfg.IsEnabled() {
		return nil
	}
	base := cfg.basePath()
	paths := []string{base}
	for _, p := range viewerAPIPaths {
		paths = append(paths, base+p)
	}
	return paths
}

// Router mounts the Ashurbanipal viewer's routes (the UI plus the API
// routes) at cfg's base path into a plain http.Handler — no framework
// choice baked in, so it mounts into any net/http-compatible mux (stdlib
// ServeMux, Chi, or anything else).
//
// sources is the one seam to the database (see DbSource in db.go); hosts
// construct them before routing. sources MUST be non-empty — a host with
// nothing to browse should pass Enabled: false instead of an empty slice.
// Sibling config is never rejected: /api/siblings reports what it
// corrected in "warnings".
//
// When cfg.Enabled is false — including the zero value Config{}, which
// MUST mean disabled — Router returns a handler that 404s every request,
// indistinguishable from the viewer never having been mounted at all
// (spec/protocol.md §4). With cfg.AllowedHosts set, a request whose Host
// is not listed gets the same 404 (§3.1).
func Router(cfg Config, sources []NamedSource) http.Handler {
	if !cfg.IsEnabled() {
		return http.NotFoundHandler()
	}
	if len(sources) == 0 {
		panic("ashurbanipal.Router: at least one source is required")
	}

	limits := cfg.Limits.WithDefaults()
	client := &http.Client{}
	base := cfg.basePath()

	mux := http.NewServeMux()
	mux.HandleFunc("GET "+base, pageHandler(cfg.DisablePageCompression))
	mux.Handle("GET "+base+"/api/sources", withAPIHeaders(listSourcesHandler(sources)))
	mux.Handle("GET "+base+"/api/schemas", withAPIHeaders(listSchemasHandler(sources)))
	mux.Handle("GET "+base+"/api/tables", withAPIHeaders(listTablesHandler(sources)))
	mux.Handle("GET "+base+"/api/table-counts", withAPIHeaders(tableCountsHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/data", withAPIHeaders(tableDataHandler(sources, limits)))
	mux.Handle("GET "+base+"/api/tables/common-values", withAPIHeaders(commonValuesHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/referenced-by", withAPIHeaders(referencedByHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/structure", withAPIHeaders(structureHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/join", withAPIHeaders(tableJoinHandler(sources, limits)))
	mux.Handle("GET "+base+"/api/tables/count", withAPIHeaders(tableCountHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/join/count", withAPIHeaders(tableJoinCountHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/value-counts", withAPIHeaders(valueCountsHandler(sources)))
	mux.Handle("GET "+base+"/api/tables/join/value-counts", withAPIHeaders(joinValueCountsHandler(sources)))
	mux.Handle("GET "+base+"/api/foreign-keys", withAPIHeaders(foreignKeysHandler(sources)))
	mux.Handle("GET "+base+"/api/siblings", withAPIHeaders(siblingsHandler(client, cfg.siblingsView())))
	return withHostCheck(newHostAllowList(cfg.AllowedHosts), mux)
}

// defaultSource is what an absent source param resolves to, which
// /api/sources reports as "default".
func defaultSource(sources []NamedSource) NamedSource {
	return sources[0]
}

// resolveSource resolves the "source" query param against sources the same
// way a schema name resolves against a live catalog list (spec/protocol.md
// §1/§6): absent means the first-registered default, present means an
// exact match or a *NotAllowedError — never a fallback guess.
func resolveSource(sources []NamedSource, requested *string) (DbSource, error) {
	if requested == nil {
		return defaultSource(sources).Source, nil
	}
	for _, s := range sources {
		if s.Name == *requested {
			return s.Source, nil
		}
	}
	return nil, &NotAllowedError{Kind: NotAllowedSource, What: fmt.Sprintf("source %q", *requested)}
}

// querySource returns the "source" query param as a *string, nil when
// absent — mirrors querySchema.
func querySource(q url.Values) *string {
	if !q.Has("source") {
		return nil
	}
	s := q.Get("source")
	return &s
}

type SourceEntry struct {
	Name   string `json:"name"`
	Engine Engine `json:"engine"`
}

type SchemaEntry struct {
	Name string `json:"name"`
}

func listSourcesHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		entries := make([]SourceEntry, len(sources))
		for i, s := range sources {
			entries[i] = SourceEntry{Name: s.Name, Engine: s.Source.Engine()}
		}
		writeJSON(w, struct {
			Sources []SourceEntry `json:"sources"`
			Default string        `json:"default"`
		}{entries, defaultSource(sources).Name})
	}
}

// withAPIHeaders stamps every API response, success or error
// (spec/protocol.md §2/§7), with the protocol version header and nosniff,
// which stops a browser from rendering echoed request text as HTML. The
// HTML route (pageHandler) is wired directly, without this wrapper, since
// §5.1 carries neither.
func withAPIHeaders(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(protocolHeader, protocolVersion)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		h(w, r)
	}
}

func pageHandler(disableCompression bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if disableCompression {
			_, _ = w.Write(dbviewerHTML)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		if acceptsGzip(r.Header.Values("Accept-Encoding")) {
			w.Header().Set("Content-Encoding", "gzip")
			_, _ = w.Write(dbviewerHTMLGzip)
			return
		}
		_, _ = w.Write(dbviewerHTML)
	}
}

// acceptsGzip reads Accept-Encoding per RFC 9110 §12.5.3: an explicit gzip
// (or x-gzip) entry wins over "*", and q=0 means not acceptable.
func acceptsGzip(headers []string) bool {
	gzipQ, starQ := -1.0, -1.0
	for _, header := range headers {
		for _, entry := range strings.Split(header, ",") {
			params := strings.Split(entry, ";")
			q := 1.0
			for _, param := range params[1:] {
				name, value, _ := strings.Cut(strings.TrimSpace(param), "=")
				if strings.EqualFold(strings.TrimSpace(name), "q") {
					parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
					if err != nil {
						parsed = 0
					}
					q = parsed
				}
			}
			switch strings.ToLower(strings.TrimSpace(params[0])) {
			case "gzip", "x-gzip":
				gzipQ = q
			case "*":
				starQ = q
			}
		}
	}
	if gzipQ >= 0 {
		return gzipQ > 0
	}
	return starQ > 0
}

func writeJSON(w http.ResponseWriter, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// problemDetails is an RFC 9457 Problem Details body (spec/protocol.md §2).
type problemDetails struct {
	Type   string `json:"type"`
	Title  string `json:"title"`
	Status int    `json:"status"`
	Code   string `json:"code"`
}

func httpProblemError(w http.ResponseWriter, status int, code, title string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problemDetails{Type: "about:blank", Title: title, Status: status, Code: code})
}

// writeError maps a DbSource error to the wire's error codes
// (spec/protocol.md §2): a *NotAllowedError carries its own kind/code; a
// *FilterError is always invalid_filter; a *BadJoinError is invalid_join; a
// *BadParamError is invalid_parameter; an *UnsortableError is
// unsortable_column; a statement stopped by the query timeout is
// query_timeout (500); anything else is a database failure (database_error,
// 500) (docs/adapter-decisions.md §6).
func writeError(w http.ResponseWriter, err error) {
	var notAllowed *NotAllowedError
	if errors.As(err, &notAllowed) {
		httpProblemError(w, http.StatusBadRequest, notAllowed.Kind.Code(), err.Error())
		return
	}
	var filter *FilterError
	if errors.As(err, &filter) {
		httpProblemError(w, http.StatusBadRequest, "invalid_filter", err.Error())
		return
	}
	var badJoinErr *BadJoinError
	if errors.As(err, &badJoinErr) {
		httpProblemError(w, http.StatusBadRequest, "invalid_join", err.Error())
		return
	}
	var badParam *BadParamError
	if errors.As(err, &badParam) {
		httpProblemError(w, http.StatusBadRequest, "invalid_parameter", err.Error())
		return
	}
	var unsortable *UnsortableError
	if errors.As(err, &unsortable) {
		httpProblemError(w, http.StatusBadRequest, "unsortable_column", err.Error())
		return
	}
	var ungroupable *UngroupableError
	if errors.As(err, &ungroupable) {
		httpProblemError(w, http.StatusBadRequest, "ungroupable_column", err.Error())
		return
	}
	if isQueryTimeout(err) {
		httpProblemError(w, http.StatusInternalServerError, "query_timeout", "query timed out")
		return
	}
	slog.Error("ashurbanipal: database error", "err", err)
	httpProblemError(w, http.StatusInternalServerError, "database_error", "database error")
}

// querySchema returns the "schema" query param as a *string, nil when
// absent — the same optionality QueryOpts.Sort already uses, so an absent
// param and a resolved current_schema() fallback stay distinguishable all
// the way down to each backend's own resolveSchema.
func querySchema(q url.Values) *string {
	if !q.Has("schema") {
		return nil
	}
	s := q.Get("schema")
	return &s
}

func listSchemasHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := resolveSource(sources, querySource(r.URL.Query()))
		if err != nil {
			writeError(w, err)
			return
		}
		listing, err := c.ListSchemas(r.Context())
		if err != nil {
			writeError(w, err)
			return
		}
		entries := make([]SchemaEntry, len(listing.Schemas))
		for i, name := range listing.Schemas {
			entries[i].Name = name
		}
		// Default is always present, as null when there is none (spec/protocol.md §5.7).
		writeJSON(w, struct {
			Schemas []SchemaEntry `json:"schemas"`
			Default *string       `json:"default"`
		}{entries, listing.Default})
	}
}

func listTablesHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		tables, err := c.ListTables(r.Context(), querySchema(q))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, struct {
			Tables []TableInfo `json:"tables"`
		}{tables})
	}
}

func tableCountsHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		counts, err := c.TableCounts(r.Context(), querySchema(q))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, struct {
			Counts []CountEntry `json:"counts"`
		}{counts})
	}
}

func tableDataHandler(sources []NamedSource, limits Limits) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table parameter is required")
			return
		}
		table := q.Get("table")

		conditions, err := filterParam(q, ParseFilter)
		if err != nil {
			writeError(w, err)
			return
		}

		requestedLimit, err := parseSaturating(q, "limit")
		if err != nil {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", err.Error())
			return
		}
		limit := int64(limits.DefaultPageSize)
		if requestedLimit != nil {
			limit = *requestedLimit
		}
		limit = clamp64(limit, 1, int64(limits.MaxPageSize))

		requestedOffset, err := parseSaturating(q, "offset")
		if err != nil {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", err.Error())
			return
		}
		offset := int64(0)
		if requestedOffset != nil {
			offset = *requestedOffset
		}

		var sort *string
		if s := q.Get("sort"); s != "" {
			sort = &s
		}

		descending := false
		switch order := q.Get("order"); order {
		case "", "asc":
		case "desc":
			descending = true
		default:
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", fmt.Sprintf("invalid order %q (expected \"asc\" or \"desc\")", order))
			return
		}

		data, err := c.QueryTable(r.Context(), querySchema(q), table, QueryOpts{
			Limit:      limit,
			Offset:     offset,
			Sort:       sort,
			Descending: descending,
			Filter:     conditions,
		})
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, data)
	}
}

// countResponse is GET /api/tables/count and /api/tables/join/count
// (spec/protocol.md §5.12).
type countResponse struct {
	Count int64 `json:"count"`
}

// filterParam reads the filter param with parse; an empty param or an empty
// array means no filter (spec/protocol.md §5.4.2).
func filterParam(q url.Values, parse func(string) ([]Condition, error)) ([]Condition, error) {
	raw := q.Get("filter")
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	parsed, err := parse(raw)
	if err != nil || len(parsed) == 0 {
		return nil, err
	}
	return parsed, nil
}

func tableCountHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table parameter is required")
			return
		}
		conditions, err := filterParam(q, ParseFilter)
		if err != nil {
			writeError(w, err)
			return
		}
		n, err := c.CountTable(r.Context(), querySchema(q), q.Get("table"), conditions)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, countResponse{Count: n})
	}
}

func valueCountsHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") || !q.Has("column") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table and column parameters are required")
			return
		}
		conditions, err := filterParam(q, ParseFilter)
		if err != nil {
			writeError(w, err)
			return
		}
		counts, err := c.ValueCounts(r.Context(), querySchema(q), q.Get("table"), q.Get("column"), conditions)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, counts)
	}
}

func joinValueCountsHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("join") || !q.Has("column") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "join and column parameters are required")
			return
		}
		spec, err := ParseJoin(q.Get("join"))
		if err != nil {
			writeError(w, err)
			return
		}
		columnJoin := 0
		if q.Has("column_join") {
			columnJoin, err = strconv.Atoi(q.Get("column_join"))
			if err != nil {
				httpProblemError(w, http.StatusBadRequest, "invalid_parameter",
					fmt.Sprintf("invalid column_join %q (expected a table position)", q.Get("column_join")))
				return
			}
		}
		conditions, err := filterParam(q, ParseFilterForJoin)
		if err != nil {
			writeError(w, err)
			return
		}
		counts, err := c.ValueCountsJoin(r.Context(), querySchema(q), spec, columnJoin, q.Get("column"), conditions)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, counts)
	}
}

func tableJoinCountHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("join") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "join parameter is required")
			return
		}
		spec, err := ParseJoin(q.Get("join"))
		if err != nil {
			writeError(w, err)
			return
		}
		conditions, err := filterParam(q, ParseFilterForJoin)
		if err != nil {
			writeError(w, err)
			return
		}
		n, err := c.CountJoin(r.Context(), querySchema(q), spec, conditions)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, countResponse{Count: n})
	}
}

func tableJoinHandler(sources []NamedSource, limits Limits) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("join") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "join parameter is required")
			return
		}
		spec, err := ParseJoin(q.Get("join"))
		if err != nil {
			writeError(w, err)
			return
		}

		conditions, err := filterParam(q, ParseFilterForJoin)
		if err != nil {
			writeError(w, err)
			return
		}

		requestedLimit, err := parseSaturating(q, "limit")
		if err != nil {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", err.Error())
			return
		}
		limit := int64(limits.DefaultPageSize)
		if requestedLimit != nil {
			limit = *requestedLimit
		}
		limit = clamp64(limit, 1, int64(limits.MaxPageSize))

		requestedOffset, err := parseSaturating(q, "offset")
		if err != nil {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", err.Error())
			return
		}
		offset := int64(0)
		if requestedOffset != nil {
			offset = *requestedOffset
		}

		var sort *string
		if s := q.Get("sort"); s != "" {
			sort = &s
		}
		var sortJoin *int
		if q.Has("sort_join") {
			n, err := strconv.Atoi(q.Get("sort_join"))
			if err != nil {
				httpProblemError(w, http.StatusBadRequest, "invalid_parameter",
					fmt.Sprintf("invalid sort_join %q (expected a table position)", q.Get("sort_join")))
				return
			}
			sortJoin = &n
		}

		descending := false
		switch order := q.Get("order"); order {
		case "", "asc":
		case "desc":
			descending = true
		default:
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", fmt.Sprintf("invalid order %q (expected \"asc\" or \"desc\")", order))
			return
		}

		data, err := c.QueryJoin(r.Context(), querySchema(q), spec, JoinOpts{
			Limit:      limit,
			Offset:     offset,
			Sort:       sort,
			SortJoin:   sortJoin,
			Descending: descending,
			Filter:     conditions,
		})
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, data)
	}
}

func commonValuesHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") || !q.Has("column") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table and column parameters are required")
			return
		}
		values, err := c.CommonValues(r.Context(), querySchema(q), q.Get("table"), q.Get("column"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, struct {
			Values []CommonValueEntry `json:"values"`
		}{values})
	}
}

func referencedByHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table parameter is required")
			return
		}
		entries, err := c.ReferencedBy(r.Context(), querySchema(q), q.Get("table"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, struct {
			ReferencedBy []ReferencedByEntry `json:"referenced_by"`
		}{entries})
	}
}

func foreignKeysHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		keys, err := c.ForeignKeys(r.Context(), querySchema(q))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, struct {
			ForeignKeys []ForeignKey `json:"foreign_keys"`
		}{keys})
	}
}

func structureHandler(sources []NamedSource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		c, err := resolveSource(sources, querySource(q))
		if err != nil {
			writeError(w, err)
			return
		}
		if !q.Has("table") {
			httpProblemError(w, http.StatusBadRequest, "invalid_parameter", "table parameter is required")
			return
		}
		structure, err := c.Structure(r.Context(), querySchema(q), q.Get("table"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, structure)
	}
}

func siblingsHandler(client *http.Client, view siblingsView) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		statuses := checkSiblings(r.Context(), client, view)
		writeJSON(w, struct {
			Instance *Instance       `json:"instance,omitempty"`
			Siblings []SiblingStatus `json:"siblings"`
			Warnings []string        `json:"warnings,omitempty"`
		}{view.Instance, statuses, view.Warnings})
	}
}

func clamp64(v, lo, hi int64) int64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// parseSaturating parses a query param as an arbitrary-precision integer
// and saturates it into [0, math.MaxInt64], mirroring the Rust
// reference's deserialize_saturating_u32 and the Spring Boot starter's
// own parseSaturating: spec/protocol.md §5.4 requires limit/offset to be
// clamped, never rejected, for any out-of-range numeric value. Binding
// the param straight into a native int type (as a naive query-param
// decode would) lets a value outside that type's range 400 before this
// code ever runs; parsing as math/big.Int first and saturating sidesteps
// that. Only genuinely non-numeric text ("abc", "1.5", "") still 400s.
func parseSaturating(q url.Values, key string) (*int64, error) {
	if !q.Has(key) {
		return nil, nil
	}
	raw := strings.TrimSpace(q.Get(key))
	if raw == "" {
		return nil, nil
	}
	n, ok := new(big.Int).SetString(raw, 10)
	if !ok {
		return nil, fmt.Errorf("invalid integer parameter %q: %q", key, raw)
	}
	if n.Sign() < 0 {
		n = big.NewInt(0)
	} else if n.Cmp(big.NewInt(math.MaxInt64)) > 0 {
		n = big.NewInt(math.MaxInt64)
	}
	v := n.Int64()
	return &v, nil
}
