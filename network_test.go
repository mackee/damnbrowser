package damnbrowser

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type answer func(*http.Request) *http.Response

func (a answer) RoundTrip(req *http.Request) (*http.Response, error) { return a(req), nil }

func TestOriginHeader(t *testing.T) {
	page := parseURL(t, "https://example.com/a")
	for _, tt := range []struct {
		s           sender
		method, url string
		want        string
	}{
		{sender{use: navigating}, "POST", "https://example.com/", ""},
		{sender{navigating, page, false}, "GET", "https://other.com/", ""},
		{sender{navigating, page, false}, "POST", "https://other.com/", "https://example.com"},
		{sender{navigating, page, false}, "POST", "https://example.com/", "https://example.com"},
		{sender{matching, page, false}, "GET", "https://example.com/", ""},
		{sender{matching, page, false}, "HEAD", "https://other.com/", "https://example.com"},
		{sender{matching, page, false}, "PUT", "https://example.com/", "https://example.com"},
		{sender{including, page, false}, "GET", "https://other.com/", "https://example.com"},
		{sender{omitting, page, false}, "GET", "https://other.com/", "https://example.com"},
	} {
		var got http.Header
		tr := &transport{answer(func(r *http.Request) *http.Response {
			got = r.Header
			return &http.Response{Header: http.Header{}, Body: http.NoBody}
		}), newCookies()}
		req, err := http.NewRequestWithContext(context.WithValue(t.Context(), senderKey{}, tt.s), tt.method, tt.url, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"Origin", "Cookie", "Referer"} {
			req.Header.Set(name, "https://forged.example/")
		}
		if _, err := tr.RoundTrip(req); err != nil {
			t.Fatal(err)
		}
		if got.Get("Origin") != tt.want {
			t.Errorf("%v %s %s: Origin is %q, want %q", tt.s.use, tt.method, tt.url, got.Get("Origin"), tt.want)
		}
		if strings.Contains(got.Get("Cookie")+got.Get("Referer"), "forged") {
			t.Errorf("%v %s %s: the page chose the headers %v", tt.s.use, tt.method, tt.url, got)
		}
	}
}

func TestShares(t *testing.T) {
	const origin = "https://example.com"
	for _, tt := range []struct {
		origin, credentials string
		want                bool
	}{
		{origin, "true", true}, {origin, "", false}, {origin, "false", false}, {"*", "true", false}, {"", "true", false}, {"https://other.com", "true", false},
	} {
		h := http.Header{"Access-Control-Allow-Origin": {tt.origin}, "Access-Control-Allow-Credentials": {tt.credentials}}
		if got := shares(&http.Response{Header: h}, origin); got != tt.want {
			t.Errorf("shares(%q, %q) = %v", tt.origin, tt.credentials, got)
		}
	}
}

// The page tells where it is, but only within its origin.
func TestLocation(t *testing.T) {
	d := &document{url: parseURL(t, "https://example.com/a")}
	for href, want := range map[string]string{
		"https://example.com/b?c": "https://example.com/b?c", "https://other.com/": "https://example.com/a",
		"http://example.com/": "https://example.com/a", "": "https://example.com/a", "https://example.com/%zz": "https://example.com/a",
	} {
		if got := d.location(href).String(); got != want {
			t.Errorf("location(%q) = %s, want %s", href, got, want)
		}
	}
}

func TestTraverse(t *testing.T) {
	visits := func(sizes ...int) (out []*visit) {
		for _, n := range sizes {
			out = append(out, &visit{Entries: make([]entry, n)})
		}
		return out
	}
	p := &Page{visits: visits(2, 1, 5, 3, 1), current: 2}
	for delta, want := range map[int][2]int{
		-1: {1, 0}, -2: {0, 1}, -3: {0, 0}, -4: {-1, 0}, -9: {-1, 0}, 0: {-1, 0},
		1: {3, 0}, 3: {3, 2}, 4: {4, 0}, 5: {-1, 0}, 9: {-1, 0},
	} {
		if target, index := p.traverse(delta); target != want[0] || index != want[1] {
			t.Errorf("traverse(%d) = %d, %d, want %v", delta, target, index, want)
		}
	}
}

func TestResponseLimit(t *testing.T) {
	defer func(n int64) { maxBody = n }(maxBody)
	maxBody = 1000
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for range len(r.URL.Path) - 1 {
			w.Write([]byte(strings.Repeat("x", 250)))
			w.(http.Flusher).Flush()
			time.Sleep(20 * time.Millisecond)
		}
	}))
	defer srv.Close()
	p, err := (&Browser{AllowPrivateNetwork: true}).Open(t.Context(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for path, want := range map[string]string{"/1234": "1000", "/12345": "TypeError"} {
		if _, err := p.Eval(`globalThis.result = ""; fetch("` + path + `").then((r) => r.text()).then((t) => { result = t.length }, (e) => { result = e.name }); 0`); err != nil {
			t.Fatal(err)
		}
		if ok, err := p.WaitFor("result", 0); !ok || err != nil {
			t.Fatal(ok, err)
		}
		if got, _ := p.Eval("result"); got != want {
			t.Errorf("%s: got %s, want %s", path, got, want)
		}
	}
}
