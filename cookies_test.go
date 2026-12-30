package damnbrowser

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func parseURL(t interface{ Fatal(args ...any) }, s string) *url.URL {
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestScriptCookies(t *testing.T) {
	u := parseURL(t, "https://www.example.com/dir/page")
	for _, tt := range []struct{ line, want string }{
		{"a=1; max-age=1; expires=Thu, 01 Jan 1970 00:00:00 GMT", "a=1"},
		{"a=1; expires=Thu, 01 Jan 1970 00:00:00 GMT", ""},
		{"a=1; expires=Thu, 01-Jan-1970 00:00:00 GMT", ""},
		{"a=1; expires=Thursday, 01-Jan-70 00:00:00 GMT", ""},
		{"a=1; EXPIRES=Fri, 31 Dec 2100 23:59:59 GMT", "a=1"},
		{"a=1; max-age=0; expires=Fri, 31 Dec 2100 23:59:59 GMT", ""},
		{"a=1; Max-Age=-5", ""},
		{"a=1; Max-Age=-99999999999999999999", ""},
		{"a=1; max-age=99999999999999999999", "a=1"},
		{"a=1; max-age=9999999999", "a=1"},
		{"a=1; max-age=soon", "a=1"},
		{"a=1; max-age=-", "a=1"},
		{"a=1; max-age=", "a=1"},
		{"a=1; max-age=0x", "a=1"},
		{"a=1; expires=never", "a=1"},
		{"a=1; max-ages=0", "a=1"},
		{"  a  =  1  ", "a=1"},
		{"flag", "flag"},
		{"=flag", "flag"},
		{"a=", "a="},
		{"a=b=c", "a=b=c"},
		{`a={"b":"é, \\"}`, `a={"b":"é, \\"}`},
		{`a="1"`, `a="1"`},
		{"", ""},
		{"=", ""},
		{"; path=/", ""},
		{"a=1; path=/dir", "a=1"},
		{"a=1; path=/other", ""},
		{"a=1; domain=example.com", "a=1"},
		{"a=1; domain=.Example.com", "a=1"},
		{"a=1; domain=other.com", ""},
		{"a=1; domain=com", ""},
		{"a=1; HttpOnly", ""},
		{"a=1\n; path=/", ""},
		{"a=1\x7f", ""},
		{"a=\t1", "a=1"},
		{"__Secure-a=1", ""},
		{"__Secure-a=1; Secure", "__Secure-a=1"},
		{"__Host-a=1; Secure; path=/", "__Host-a=1"},
		{"__host-a=1; Secure", ""},
		{"__Host-a=1; path=/", ""},
		{"__Host-a=1; Secure; path=/; domain=www.example.com", ""},
		{"a=" + strings.Repeat("x", maxCookie-1), "a=" + strings.Repeat("x", maxCookie-1)},
		{"a=" + strings.Repeat("x", maxCookie), ""},
	} {
		c := newCookies()
		c.storeFromScript(u, tt.line)
		if got := c.forScript(u); got != tt.want {
			t.Errorf("document.cookie = %.60q gives %.60q, want %.60q", tt.line, got, tt.want)
		}
	}
	// Setting a cookie again changes or removes it, and it keeps its place.
	c := newCookies()
	for _, line := range []string{"a=1", "b=2", "c=3", "a=4", "b=; max-age=0", ""} {
		c.storeFromScript(u, line)
	}
	if got := c.forScript(u); got != "a=4; c=3" {
		t.Errorf("got %q", got)
	}
}

func TestCookieRoundTrip(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		u := parseURL(t, "https://example.com/")
		c := newCookies()
		model := map[string]string{}
		for range rapid.IntRange(1, 6).Draw(t, "cookies") {
			name := rapid.StringMatching("[a-cX!#$%&'*+.^_`|~-]{1,2}").Draw(t, "name")
			value := rapid.StringMatching(`[a-c019=/%"{}:,\\é]{0,8}`).Draw(t, "value")
			sameSite := rapid.SampledFrom([]string{"", "; samesite=Lax", "; SameSite=strict", "; SameSite=None; Secure", "; samesite=x"}).Draw(t, "attribute")
			c.storeFromScript(u, name+"="+value+sameSite)
			model[name] = value
		}
		got := map[string]string{}
		for pair := range strings.SplitSeq(c.forScript(u), "; ") {
			name, value, _ := strings.Cut(pair, "=")
			got[name] = value
		}
		if len(got) != len(model) {
			t.Fatalf("got %v, want %v", got, model)
		}
		for name, value := range model {
			if got[name] != value {
				t.Fatalf("%s is %q, want %q", name, got[name], value)
			}
		}
	})
}

func TestSites(t *testing.T) {
	for _, tt := range []struct {
		a, b         string
		origin, site bool
	}{
		{"https://example.com/a", "https://example.com:443/b", true, true},
		{"http://EXAMPLE.com", "http://example.com:80", true, true},
		{"http://example.com", "https://example.com", false, false},
		{"https://example.com", "https://example.com:8443", false, true},
		{"https://a.example.com", "https://b.example.com", false, true},
		{"https://a.example.co.jp", "https://b.example.co.jp", false, true},
		{"https://a.co.jp", "https://b.co.jp", false, false},
		{"https://a.github.io", "https://b.github.io", false, false},
		{"http://10.0.0.1", "http://9.0.0.1", false, false},
		{"http://10.0.0.1", "http://a.0.1", false, false},
		{"http://a.0.1", "http://10.0.0.1", false, false},
		{"http://localhost:1", "http://localhost:2", false, true},
		{"http://localhost", "http://other", false, false},
	} {
		a, b := parseURL(t, tt.a), parseURL(t, tt.b)
		if got := sameOrigin(a, b); got != tt.origin {
			t.Errorf("sameOrigin(%s, %s) = %v", a, b, got)
		}
		if got := sameSite(a, b); got != tt.site {
			t.Errorf("sameSite(%s, %s) = %v", a, b, got)
		}
	}
}

func TestReferrer(t *testing.T) {
	page := parseURL(t, "https://me:pw@example.com/a?b#c")
	for _, tt := range []struct {
		s        sender
		to, want string
	}{
		{sender{page: page}, "https://example.com/x", "https://example.com/a?b"},
		{sender{page: page}, "https://www.example.com/x", "https://example.com/"},
		{sender{page: page}, "http://example.com/x", ""},
		{sender{page: page, quiet: true}, "https://example.com/x", ""},
		{sender{}, "https://example.com/x", ""},
		{sender{page: parseURL(t, "http://example.com/a")}, "https://example.com/x", "http://example.com/"},
	} {
		if got := tt.s.referrer(parseURL(t, tt.to)); got != tt.want {
			t.Errorf("the referrer for %s is %q, want %q", tt.to, got, tt.want)
		}
	}
}

func TestFollow(t *testing.T) {
	request := func(u string) *http.Request {
		return &http.Request{URL: parseURL(t, u), Header: http.Header{"Authorization": {"x"}}}
	}
	from := request("https://example.com/")
	for u, kept := range map[string]string{"https://example.com/b": "x", "https://example.com:8443/": ""} {
		req := request(u)
		if err := follow(req, []*http.Request{from}); err != nil || req.Header.Get("Authorization") != kept {
			t.Errorf("a redirect to %s sends authorization %q, error %v", u, req.Header.Get("Authorization"), err)
		}
	}
	// Later hops within the foreign origin, or back home, do not get it back.
	away := request("https://example.com:8443/")
	for _, u := range []string{"https://example.com:8443/b", "https://example.com/"} {
		req := request(u)
		if err := follow(req, []*http.Request{from, away}); err != nil || req.Header.Get("Authorization") != "" {
			t.Errorf("a second redirect to %s sends authorization %q, error %v", u, req.Header.Get("Authorization"), err)
		}
	}
	via := make([]*http.Request, maxRedirects)
	for i := range via {
		via[i] = from
	}
	if err := follow(from, via); err != nil {
		t.Errorf("%d redirects: %v", len(via), err)
	}
	if err := follow(from, append(via, from)); err == nil {
		t.Errorf("%d redirects are allowed", len(via)+1)
	}
}
