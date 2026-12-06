package ashurbanipal

import (
	"context"
	"net/http"
	"net/url"
	"sync"
	"time"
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

// checkSiblings health-checks every sibling in parallel, keeping
// configuration order.
func checkSiblings(ctx context.Context, client *http.Client, view siblingsView) []SiblingStatus {
	statuses := make([]SiblingStatus, len(view.Siblings))
	var wg sync.WaitGroup
	for i, sibling := range view.Siblings {
		wg.Go(func() { statuses[i] = checkSibling(ctx, client, view, sibling) })
	}
	wg.Wait()
	return statuses
}

// checkSibling never fails: a sibling with no health path is not checked
// (Healthy nil), and any check failure is Healthy false, never an error
// response (spec/protocol.md §5.6).
func checkSibling(ctx context.Context, client *http.Client, view siblingsView, sibling Sibling) SiblingStatus {
	status := SiblingStatus{Name: sibling.Name, Label: sibling.Label, BaseURL: sibling.BaseURL}
	switch {
	case view.isInstance(sibling):
		status.Healthy = new(true)
	case sibling.HealthPath != "":
		status.Healthy = new(probeSibling(ctx, client, sibling))
	}
	return status
}

// probeSibling is false on a network error, non-2xx, timeout or
// unresolvable URL.
func probeSibling(ctx context.Context, client *http.Client, sibling Sibling) bool {
	healthURL, ok := siblingHealthURL(sibling.BaseURL, sibling.HealthPath)
	if !ok {
		return false
	}
	checkCtx, cancel := context.WithTimeout(ctx, siblingTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(checkCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode >= 200 && resp.StatusCode < 300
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
