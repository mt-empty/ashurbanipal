package ashurbanipal

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPageIsSentUncompressedWhenCompressionIsOff(t *testing.T) {
	handler := Router(
		Config{Enabled: true, DisablePageCompression: true},
		[]NamedSource{{Name: "primary", Source: nil}},
	)
	req := httptest.NewRequest(http.MethodGet, "/__ashurbanipal", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("Content-Encoding"); got != "" {
		t.Errorf("Content-Encoding: got %q, want none", got)
	}
	if got := rec.Header().Get("Vary"); got != "" {
		t.Errorf("Vary: got %q, want none", got)
	}
	if !bytes.Equal(rec.Body.Bytes(), dbviewerHTML) {
		t.Error("the body is not the uncompressed page")
	}
}

func TestAcceptsGzip(t *testing.T) {
	cases := []struct {
		headers []string
		want    bool
	}{
		{nil, false},
		{[]string{""}, false},
		{[]string{"gzip"}, true},
		{[]string{"GZIP"}, true},
		{[]string{"x-gzip"}, true},
		{[]string{"gzip, deflate, br, zstd"}, true},
		{[]string{"br", "gzip"}, true},
		{[]string{"gzip;q=0"}, false},
		{[]string{"gzip; q=0.000"}, false},
		{[]string{"gzip;q=0.5"}, true},
		{[]string{"br"}, false},
		{[]string{"identity"}, false},
		{[]string{"*"}, true},
		{[]string{"*;q=0"}, false},
		{[]string{"gzip;q=0, *"}, false},
		{[]string{"*;q=0, gzip"}, true},
		{[]string{"gzip;q=abc"}, false},
	}
	for _, c := range cases {
		if got := acceptsGzip(c.headers); got != c.want {
			t.Errorf("acceptsGzip(%q) = %v, want %v", c.headers, got, c.want)
		}
	}
}
