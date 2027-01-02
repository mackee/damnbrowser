package damnbrowser

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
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
		{sender{use: navigating, page: page, quiet: false}, "GET", "https://other.com/", ""},
		{sender{use: navigating, page: page, quiet: false}, "POST", "https://other.com/", "https://example.com"},
		{sender{use: navigating, page: page, quiet: false}, "POST", "https://example.com/", "https://example.com"},
		{sender{use: matching, page: page, quiet: false}, "GET", "https://example.com/", ""},
		{sender{use: matching, page: page, quiet: false}, "HEAD", "https://other.com/", "https://example.com"},
		{sender{use: matching, page: page, quiet: false}, "PUT", "https://example.com/", "https://example.com"},
		{sender{use: including, page: page, quiet: false}, "GET", "https://other.com/", "https://example.com"},
		{sender{use: omitting, page: page, quiet: false}, "GET", "https://other.com/", "https://example.com"},
		{sender{use: embedding, page: page, quiet: false}, "GET", "https://other.com/", ""},
	} {
		var got http.Header
		tr := &transport{base: answer(func(r *http.Request) *http.Response {
			got = r.Header
			return &http.Response{Header: http.Header{}, Body: http.NoBody}
		}), cookies: NewCookieJar()}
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
	d := &document{site: parseURL(t, "https://example.com/a")}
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

func TestRedirectChains(t *testing.T) {
	const home, sibling, third, foreign = "https://a.example.com/", "https://b.example.com/", "https://c.example.com/", "https://other.com/"
	page := parseURL(t, home)
	for _, tt := range []struct {
		chain               []string
		origin              string
		including, matching bool
	}{
		{[]string{home}, "https://a.example.com", true, true},
		{[]string{home, home}, "https://a.example.com", true, true},
		{[]string{home, sibling}, "https://a.example.com", true, false},
		{[]string{sibling, sibling}, "https://a.example.com", true, false},
		{[]string{sibling, home}, "null", true, false},
		{[]string{home, sibling, third}, "null", true, false},
		{[]string{sibling, third, third}, "null", true, false},
		{[]string{home, foreign}, "https://a.example.com", false, false},
		{[]string{foreign, home}, "null", false, false},
	} {
		var urls []*url.URL
		var req *http.Request
		for _, u := range tt.chain {
			next := &http.Request{URL: parseURL(t, u)}
			if req != nil {
				next.Response = &http.Response{Request: req}
			}
			req, urls = next, append(urls, next.URL)
		}
		if got := chain(req); !slices.Equal(got, urls) {
			t.Errorf("chain is %v, want %v", got, urls)
		}
		if got := (sender{page: page}).origin(urls); got != tt.origin {
			t.Errorf("%v: Origin is %q, want %q", tt.chain, got, tt.origin)
		}
		for use, want := range map[use]bool{including: tt.including, embedding: tt.including, matching: tt.matching, measuring: tt.matching, omitting: false, navigating: true} {
			if got := (sender{use: use, page: page}).trusts(urls); got != want {
				t.Errorf("%v: trusts for use %v is %v", tt.chain, use, got)
			}
		}
	}
}

func TestPreflight(t *testing.T) {
	const from = "https://a.example.com"
	page := parseURL(t, from+"/")
	allow := func(methods, headers string) http.Header {
		return http.Header{"Access-Control-Allow-Origin": {from}, "Access-Control-Allow-Credentials": {"true"},
			"Access-Control-Allow-Methods": {methods}, "Access-Control-Allow-Headers": {headers}}
	}
	form, js := "application/x-www-form-urlencoded;charset=UTF-8", "application/json"
	for _, tt := range []struct {
		name        string
		use         use
		url, method string
		header      http.Header
		status      int
		answer      http.Header
		asked       string // method and headers of the preflight request
		sent        bool
	}{
		{"form", including, "https://b.example.com/", "POST", http.Header{"Content-Type": {form}, "Accept": {"application/json, */*"}}, 200, nil, "", true},
		{"no type", including, "https://b.example.com/", "GET", nil, 200, nil, "", true},
		{"json allowed", including, "https://b.example.com/", "POST", http.Header{"Content-Type": {js}, "X-B": {"1"}}, 204, allow("", "X-b , Content-Type"), "POST content-type,x-b", true},
		{"one header missing", including, "https://b.example.com/", "POST", http.Header{"Content-Type": {js}, "X-B": {"1"}}, 200, allow("", "content-type"), "POST content-type,x-b", false},
		{"any header", including, "https://b.example.com/", "POST", http.Header{"Content-Type": {js}}, 200, allow("*", "*"), "POST content-type", false},
		{"method allowed", including, "https://b.example.com/", "DELETE", nil, 200, allow("PUT, DELETE", ""), "DELETE ", true},
		{"method missing", including, "https://b.example.com/", "DELETE", nil, 200, allow("PUT", ""), "DELETE ", false},
		{"any method", including, "https://b.example.com/", "DELETE", nil, 200, allow("*", ""), "DELETE ", false},
		{"error", including, "https://b.example.com/", "DELETE", nil, 404, allow("DELETE", ""), "DELETE ", false},
		{"no CORS", including, "https://b.example.com/", "DELETE", nil, 200, http.Header{"Access-Control-Allow-Methods": {"DELETE"}}, "DELETE ", false},
		{"strange type", including, "https://b.example.com/", "POST", http.Header{"Content-Type": {`text/plain; a="{}"`}}, 404, nil, "POST content-type", false},
		{"long accept", including, "https://b.example.com/", "GET", http.Header{"Accept": {strings.Repeat("a", 129)}}, 404, nil, "GET accept", false},
		{"same origin", including, from + "/x", "DELETE", http.Header{"X-B": {"1"}}, 404, nil, "", true},
		{"without cookies", omitting, "https://b.example.com/", "DELETE", nil, 404, nil, "", true},
		{"layout", measuring, "https://b.example.com/", "GET", nil, 404, nil, "", true},
		{"other site", including, "https://other.com/", "DELETE", nil, 404, nil, "", true},
	} {
		asked, sent := "", false
		tr := &transport{base: answer(func(r *http.Request) *http.Response {
			if r.Method == http.MethodOptions {
				asked = r.Header.Get("Access-Control-Request-Method") + " " + r.Header.Get("Access-Control-Request-Headers")
				if r.Header.Get("Cookie") != "" || r.Header.Get("Origin") != from || r.Body != nil {
					t.Errorf("%s: the preflight request has a body or the headers %v", tt.name, r.Header)
				}
				return &http.Response{StatusCode: tt.status, Header: tt.answer, Body: http.NoBody}
			}
			sent = true
			return &http.Response{StatusCode: 200, Header: allow("", ""), Body: http.NoBody}
		}), cookies: NewCookieJar()}
		tr.cookies.store(page, "sid=1; domain=example.com", false)
		req, err := http.NewRequestWithContext(context.WithValue(t.Context(), senderKey{}, sender{use: tt.use, page: page}), tt.method, tt.url, strings.NewReader("x"))
		if err != nil {
			t.Fatal(err)
		}
		if tt.header != nil {
			req.Header = tt.header
		}
		if _, err := tr.RoundTrip(req); (err == nil) != tt.sent || sent != tt.sent || asked != tt.asked {
			t.Errorf("%s: asked %q, sent %v, error %v", tt.name, asked, sent, err)
		}
	}
}

// A document that a redirect puts in place of a history entry of another origin
// gets only its own entry.
func TestArrive(t *testing.T) {
	entries := func(urls ...string) (out []entry) {
		for _, u := range urls {
			out = append(out, entry{[]byte(`"secret"`), u})
		}
		return out
	}
	const a, b, c, other = "https://a.com/1", "https://a.com/2", "https://a.com/3", "https://b.com/"
	for _, tt := range []struct {
		index   int
		to      string
		sizes   []int
		current int
	}{
		{0, a + "?x", []int{1, 3, 1}, 1},
		{0, other, []int{1, 1, 2, 1}, 1},
		{1, other, []int{1, 1, 1, 1, 1}, 2},
		{2, other, []int{1, 2, 1, 1}, 2},
	} {
		p := &Page{current: 1, visits: []*visit{{Entries: entries(other)}, {Entries: entries(a, b, c), Index: tt.index}, {Entries: entries(other)}}}
		p.arrive(parseURL(t, tt.to))
		var sizes []int
		var urls []string
		for _, v := range p.visits {
			sizes = append(sizes, len(v.Entries))
			for _, e := range v.Entries {
				urls = append(urls, e.Href)
			}
		}
		want := []string{other, a, b, c, other}
		want[1+tt.index] = tt.to
		if !slices.Equal(sizes, tt.sizes) || p.current != tt.current || !slices.Equal(urls, want) {
			t.Errorf("entry %d to %s: visits %v, current %d, URLs %v", tt.index, tt.to, sizes, p.current, urls)
			continue
		}
		v := p.visits[p.current]
		if state := string(v.Entries[v.Index].State); (state == "null") != (tt.to == other) {
			t.Errorf("entry %d to %s: state %s", tt.index, tt.to, state)
		}
	}
}

func TestFetch(t *testing.T) {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Set-Cookie", "login=1; SameSite=Strict")
		case "/missing":
			w.WriteHeader(http.StatusNotFound)
		case "/long":
			w.Write(make([]byte, maxBody+1))
		case "/slow":
			<-r.Context().Done()
		default:
			w.Header().Set("Content-Type", "image/png")
			fmt.Fprintf(w, "%s|%s|%s|%s", r.Header.Get("Cookie"), r.Header.Get("Referer"), r.Header.Get("Origin"), r.UserAgent())
		}
	})
	srv, sibling := httptest.NewServer(h), httptest.NewServer(h)
	defer srv.Close()
	defer sibling.Close()
	defer func(n int64) { maxBody = n }(maxBody)
	maxBody = 1000
	p, err := (&Browser{AllowPrivateNetwork: true, UserAgent: "me"}).Open(t.Context(), srv.URL+"/")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	// The two servers are different origins of one site, and localhost is another.
	// They do not allow the page to read anything.
	var wg sync.WaitGroup
	for url, want := range map[string]string{
		srv.URL + "/a.png":     "login=1|" + srv.URL + "/||me",
		sibling.URL + "/a.png": "login=1|" + srv.URL + "/||me",
		strings.Replace(sibling.URL, "127.0.0.1", "localhost", 1) + "/a.png": "|" + srv.URL + "/||me",
	} {
		wg.Go(func() {
			body, contentType, err := p.Fetch(t.Context(), url)
			if err != nil || string(body) != want || contentType != "image/png" {
				t.Errorf("%s: got %q, %q, %v, want %q", url, body, contentType, err, want)
			}
		})
	}
	wg.Wait()

	for _, url := range []string{srv.URL + "/missing", srv.URL + "/long", "/a.png", "file:///etc/hosts", ":"} {
		if body, _, err := p.Fetch(t.Context(), url); err == nil || body != nil {
			t.Errorf("%s: got %q, %v", url, body, err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, _, err := p.Fetch(ctx, srv.URL+"/slow"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("the context does not stop a fetch: %v", err)
	}
}

func TestFetchPrivate(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("the server was reached") }))
	defer srv.Close()
	// A page at a public address, without loading one.
	p := &Page{client: new(Browser).client(NewCookieJar())}
	p.doc = &document{page: p, site: parseURL(t, "https://example.com/")}
	if _, _, err := p.Fetch(t.Context(), srv.URL); err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Errorf("got %v", err)
	}
}
