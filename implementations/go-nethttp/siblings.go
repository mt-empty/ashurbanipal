package ashurbanipal

import (
	"context"
	"net/http"
	"net/url"
	"time"

	"golang.org/x/sync/errgroup"
)

// siblingTimeout bounds each individual health check so one dead sibling
// can't stall the /api/siblings response (spec/protocol.md §5.6).
const siblingTimeout = 3 * time.Second

// SiblingStatus is one entry of GET {mount}/api/siblings.
type SiblingStatus struct {
	Name    string `json:"name"`
	Label   string `json:"label,omitempty"`
	BaseURL string `json:"base_url"`
	// Healthy is nil when no check was made; it encodes as null, never omitted.
	Healthy *bool `json:"healthy"`
}

// checkSiblings fans health checks out in parallel via errgroup, one GET
// per sibling against its resolved health URL. A sibling with no health
// path is never checked (healthy=null). A check failure (network error,
// non-2xx, timeout, unresolvable URL) yields healthy=false, never an error
// response — errgroup's error return is unused for exactly that reason
// (spec/protocol.md §5.6: "never an error response").
func checkSiblings(ctx context.Context, client *http.Client, view siblingsView) []SiblingStatus {
	statuses := make([]SiblingStatus, len(view.Siblings))
	g, ctx := errgroup.WithContext(ctx)
	for i, sibling := range view.Siblings {
		i, sibling := i, sibling
		g.Go(func() error {
			statuses[i] = SiblingStatus{Name: sibling.Name, Label: sibling.Label, BaseURL: sibling.BaseURL}
			if view.isInstance(sibling) {
				statuses[i].Healthy = new(true)
				return nil
			}
			if sibling.HealthPath == "" {
				return nil
			}
			statuses[i].Healthy = new(false)
			healthURL, ok := siblingHealthURL(sibling.BaseURL, sibling.HealthPath)
			if !ok {
				return nil
			}
			checkCtx, cancel := context.WithTimeout(ctx, siblingTimeout)
			defer cancel()
			req, err := http.NewRequestWithContext(checkCtx, http.MethodGet, healthURL, nil)
			if err != nil {
				return nil
			}
			resp, err := client.Do(req)
			if err != nil {
				return nil
			}
			defer resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				*statuses[i].Healthy = true
			}
			return nil
		})
	}
	_ = g.Wait() // no goroutine above ever returns a non-nil error
	return statuses
}

// siblingHealthURL resolves healthPath against baseURL's origin
// (scheme + host + port), not its path — spec/protocol.md §5.6.
func siblingHealthURL(baseURL, healthPath string) (string, bool) {
	u, err := url.Parse(baseURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	origin := url.URL{Scheme: u.Scheme, Host: u.Host}
	resolved, err := origin.Parse(healthPath)
	if err != nil {
		return "", false
	}
	return resolved.String(), true
}
