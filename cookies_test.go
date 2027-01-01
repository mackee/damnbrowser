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
		{"=__Secure-a=1; Secure", ""},
		{"__Host-a; Secure; path=/", ""},
		{"=a=1", "a=1"},
		{"a=" + strings.Repeat("x", maxCookie-1), "a=" + strings.Repeat("x", maxCookie-1)},
		{"a=" + strings.Repeat("x", maxCookie), ""},
	} {
		c := NewCookieJar()
		c.storeFromScript(u, tt.line, false)
		if got := c.forScript(u, false); got != tt.want {
			t.Errorf("document.cookie = %.60q gives %.60q, want %.60q", tt.line, got, tt.want)
		}
	}
	// Setting a cookie again changes or removes it, and it keeps its place.
	c := NewCookieJar()
	for _, line := range []string{"a=1", "b=2", "c=3", "a=4", "b=; max-age=0", ""} {
		c.storeFromScript(u, line, false)
	}
	if got := c.forScript(u, false); got != "a=4; c=3" {
		t.Errorf("got %q", got)
	}
}

func TestCookieRoundTrip(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		u := parseURL(t, "https://example.com/")
		c := NewCookieJar()
		model := map[string]string{}
		for range rapid.IntRange(1, 6).Draw(t, "cookies") {
			name := rapid.StringMatching("[a-cX!#$%&'*+.^_`|~-]{1,2}").Draw(t, "name")
			value := rapid.StringMatching(`[a-c019=/%"{}:,\\é]{0,8}`).Draw(t, "value")
			sameSite := rapid.SampledFrom([]string{"", "; samesite=Lax", "; SameSite=strict", "; SameSite=None; Secure", "; samesite=x"}).Draw(t, "attribute")
			c.storeFromScript(u, name+"="+value+sameSite, false)
			model[name] = value
		}
		got := map[string]string{}
		for pair := range strings.SplitSeq(c.forScript(u, false), "; ") {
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

// A script must not replace or shadow an HttpOnly cookie, also where the page
// cannot see it.
func TestScriptsKeepHTTPOnlyCookies(t *testing.T) {
	page := parseURL(t, "https://www.example.com/dir/page")
	for _, tt := range []struct{ from, cookie, at, script string }{
		{"https://www.example.com/", "sid=1; HttpOnly", "https://www.example.com/", "sid=2"},
		{"https://www.example.com/", "sid=1; HttpOnly", "https://www.example.com/", "=sid=2"},
		{"https://www.example.com/", "sid=1; HttpOnly", "https://www.example.com/", "=sid =2"},
		{"https://www.example.com/", "sid=1; HttpOnly", "https://www.example.com/", "sid\t=2"},
		{"https://www.example.com/", "sid=1; HttpOnly", "https://www.example.com/", "=sid\t=2"},
		{"https://www.example.com/", "sid=1; HttpOnly; path=/admin", "https://www.example.com/admin", "sid=2; path=/admin"},
		{"https://www.example.com/", "sid=1; HttpOnly; path=/admin", "https://www.example.com/admin/x", "sid=2; path=/admin/x"},
		{"https://www.example.com/", "sid=1; HttpOnly; path=/admin", "https://www.example.com/admin", "sid=; path=/admin; max-age=0"},
		{"https://example.com/", "sid=1; HttpOnly", "https://example.com/", "sid=2; path=/; domain=example.com"},
		{"https://example.com/", "sid=1; HttpOnly; path=/admin", "https://example.com/admin", "sid=2; path=/admin; domain=.example.com"},
	} {
		c := NewCookieJar()
		c.store(parseURL(t, tt.from), tt.cookie, false)
		c.storeFromScript(page, tt.script, false)
		all := func(cookie) bool { return true }
		if got := cookieHeader(c.at(parseURL(t, tt.at)), all); got != "sid=1" {
			t.Errorf("%s then %s: %s gets %q", tt.cookie, tt.script, tt.at, got)
		}
	}
	c := NewCookieJar()
	c.store(page, "sid=1; HttpOnly; path=/admin", false)
	c.storeFromScript(page, "sid=2; path=/other", false)
	if got := c.forScript(parseURL(t, "https://www.example.com/other"), false); got != "sid=2" {
		t.Errorf("an unrelated path has %q", got)
	}
}

func TestInsecureConnections(t *testing.T) {
	for _, tt := range []struct{ url, line, want string }{
		{"http://example.com/", "a=2", "s=1; a=2"},
		{"http://example.com/", "a=2; Secure", "s=1"},
		{"http://example.com/", "__Host-a=2; Secure; path=/", "s=1"},
		{"http://example.com/", "s=2", "s=1"},
		{"http://www.example.com/", "s=2; domain=example.com", "s=1"},
		{"https://example.com/", "s=2", "s=2"},
	} {
		c := NewCookieJar()
		c.store(parseURL(t, "https://example.com/"), "s=1; Secure", false)
		c.store(parseURL(t, tt.url), tt.line, false)
		if got := c.forScript(parseURL(t, "https://example.com/"), false); got != tt.want {
			t.Errorf("%s sets %s: got %q, want %q", tt.url, tt.line, got, tt.want)
		}
	}
	// A cookie for the whole domain would reach the other hosts too.
	for line, want := range map[string]string{
		"s=2; domain=example.com": "s=1", "s=2; domain=.EXAMPLE.com; path=/a": "s=1", "=s =2; domain=example.com": "s=1",
		"b=2; domain=example.com": "s=1; b=2", "s=2": "s=1",
	} {
		c := NewCookieJar()
		at := parseURL(t, "https://www.example.com/a")
		c.store(at, "s=1; Secure; path=/", false)
		c.store(parseURL(t, "http://api.example.com/"), line, false)
		if got := c.forScript(at, false); got != want {
			t.Errorf("another host sets %s: got %q, want %q", line, got, want)
		}
	}
	// The jar has one form for all spellings of a host.
	for secure, tt := range map[string]struct{ insecure, domain string }{
		"https://www.example.com./": {"http://api.example.com/", "example.com"},
		"https://WWW.Example.com/":  {"http://api.example.com/", "example.com"},
		"https://www.日本語.jp/":       {"http://api.xn--wgv71a119e.jp/", "xn--wgv71a119e.jp"},
		"https://日本語.example.com/":  {"http://api.example.com/", "example.com"},
	} {
		c := NewCookieJar()
		at := parseURL(t, secure)
		c.store(at, "s=1; Secure", false)
		c.store(parseURL(t, tt.insecure), "s=2; domain="+tt.domain, false)
		if got := c.forScript(at, false); got != "s=1" {
			t.Errorf("%s then %s: got %q", secure, tt.insecure, got)
		}
	}
	for u, want := range map[string]bool{
		"https://example.com": true, "http://example.com": false, "http://LOCALHOST:1": true, "http://a.localhost": true,
		"http://127.0.0.1": true, "http://[::1]:1": true, "http://10.0.0.1": false, "http://notlocalhost": false,
	} {
		if got := isSecure(parseURL(t, u)); got != want {
			t.Errorf("isSecure(%s) = %v", u, got)
		}
	}
}

func TestProtectedCookiesOfAddresses(t *testing.T) {
	for _, host := range []string{"[::1]", "[::1]:8080", "[2001:db8::1]", "192.0.2.1", "192.0.2.1:8080", "localhost:8080"} {
		c := NewCookieJar()
		u := parseURL(t, "https://"+host+"/")
		c.store(u, "sid=1; HttpOnly", false)
		c.storeFromScript(u, "sid=2", false)
		if got := c.at(u); len(got) != 1 || got[0].value != "1" {
			t.Errorf("a script on %s changed the cookies to %v", host, got)
		}
		c.store(u, "s=1; Secure", false)
		if insecure := parseURL(t, "http://"+host+"/"); !isSecure(insecure) {
			c.store(insecure, "s=2", false)
			if got := c.forScript(u, false); got != "s=1" {
				t.Errorf("an insecure connection to %s changed the cookies to %q", host, got)
			}
		}
	}
}
