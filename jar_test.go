package damnbrowser

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/publicsuffix"
	"pgregory.net/rapid"
)

func pairs(list []*http.Cookie) []string {
	out := []string{}
	for _, k := range list {
		out = append(out, k.String())
	}
	return out
}

// The jar of net/http is the model for domains, paths and expiry. The two
// differ on purpose in the protection of Secure cookies, so those are only set
// over https, and in the order of paths with the same length. All URLs have a
// port because the model takes an IPv6 address without one for another host.
func TestJarAgainstStandard(t *testing.T) {
	hosts := []string{
		"example.com", "www.example.com", "a.www.example.com", "WWW.example.com.", "notexample.com", "example.co.jp", "co.jp",
		"a.github.io", "github.io", "localhost", "a.localhost", "192.0.2.1", "[2001:db8::1]", "日本語.jp", "xn--wgv71a119e.jp", "com",
	}
	rapid.Check(t, func(t *rapid.T) {
		model, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List})
		jar := NewCookieJar()
		host := rapid.SampledFrom(hosts)
		path := rapid.SampledFrom([]string{"", "/", "/a", "/a/", "/a/b", "/ab", "/a/b/c"})
		for range rapid.IntRange(1, 8).Draw(t, "cookies") {
			c := &http.Cookie{
				Name:   rapid.SampledFrom([]string{"a", "b"}).Draw(t, "name"),
				Value:  rapid.StringMatching(`[a-c]{0,2}`).Draw(t, "value"),
				Quoted: rapid.Bool().Draw(t, "quoted"),
				Path:   rapid.SampledFrom([]string{"", "/", "/a", "/a/", "/a/b", "a"}).Draw(t, "cookie path"),
				MaxAge: rapid.SampledFrom([]int{0, 0, -1, 1000}).Draw(t, "max-age"),
				Secure: rapid.Bool().Draw(t, "secure"),
			}
			if rapid.Bool().Draw(t, "has domain") {
				c.Domain = rapid.SampledFrom([]string{"", "."}).Draw(t, "dot") + strings.Trim(host.Draw(t, "domain"), "[]")
			}
			if days := rapid.SampledFrom([]int{0, -1, 1}).Draw(t, "expires"); days != 0 {
				c.Expires = time.Now().AddDate(0, 0, days)
			}
			u := parseURL(t, "https://"+host.Draw(t, "host")+":8443"+path.Draw(t, "path"))
			model.SetCookies(u, []*http.Cookie{c})
			jar.SetCookies(u, []*http.Cookie{c})
		}
		data, err := json.Marshal(jar)
		if err != nil {
			t.Fatal(err)
		}
		loaded := NewCookieJar()
		if err := json.Unmarshal(data, loaded); err != nil {
			t.Fatal(err)
		}
		for _, h := range hosts {
			for _, base := range []string{"https://" + h + ":8443", "http://" + h + ":8080", "ftp://" + h + ":21"} {
				u := parseURL(t, base+path.Draw(t, "request path"))
				got, want := pairs(jar.Cookies(u)), pairs(model.Cookies(u))
				if again := pairs(loaded.Cookies(u)); !slices.Equal(again, got) {
					t.Fatalf("%s: %q after loading, %q before", u, again, got)
				}
				slices.Sort(got)
				slices.Sort(want)
				if !slices.Equal(got, want) {
					t.Fatalf("%s: got %q, want %q", u, got, want)
				}
			}
		}
	})
}

func TestJarSaves(t *testing.T) {
	jar := NewCookieJar()
	u := parseURL(t, "https://www.example.com/a/b")
	for _, line := range []string{
		"session=1; HttpOnly; Secure; SameSite=Strict", "lax=1; domain=example.com; path=/; max-age=100; samesite=lax", "none=1; Secure; SameSite=None",
		"sjis=\x83\x65; path=/", `json={"a":"é"}`, "flag", "__Host-x=1; Secure; path=/", "gone=1; path=/", "gone=; path=/; max-age=0",
	} {
		jar.store(u, line, false)
	}
	v6 := parseURL(t, "http://[2001:db8::1]/")
	jar.store(v6, "six=1", false)
	data, err := json.Marshal(jar)
	if err != nil {
		t.Fatal(err)
	}
	loaded := &CookieJar{}
	loaded.store(u, "old=1", false)
	if err := json.Unmarshal(data, loaded); err != nil {
		t.Fatal(err)
	}
	for _, at := range []string{u.String(), v6.String(), "https://example.com/"} {
		got, want := loaded.at(parseURL(t, at)), jar.at(parseURL(t, at))
		if len(want) == 0 || len(got) != len(want) {
			t.Fatalf("%s: got %v, want %v", at, got, want)
		}
		for i := range want {
			if !got[i].expires.Equal(want[i].expires) {
				t.Errorf("%s expires at %v, want %v", got[i].name, got[i].expires, want[i].expires)
			}
			got[i].expires, want[i].expires = time.Time{}, time.Time{}
			if got[i] != want[i] {
				t.Errorf("got %+v, want %+v", got[i], want[i])
			}
		}
	}

	// Saved cookies follow the same rules, and an error leaves the jar alone.
	saved := `{"cookies":[{"name":"a","value":"1","domain":"example.com","path":"/"},
		{"name":"old","value":"1","domain":"example.com","path":"/","expires":"2020-01-01T00:00:00Z"},
		{"name":"b","value":"1; c=2","domain":"example.com","path":"/"},{"name":"d=e","value":"1","domain":"example.com","path":"/"},{}]}`
	if err := json.Unmarshal([]byte(saved), loaded); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"cookies":[{"name":1}]}`), loaded); err == nil {
		t.Error("a wrong type is accepted")
	}
	if data, err := json.Marshal(loaded); err != nil || string(data) != `{"cookies":[{"name":"a","value":"1","domain":"example.com","path":"/"}]}` {
		t.Errorf("got %s, error %v", data, err)
	}
	if data, err := json.Marshal(NewCookieJar()); err != nil || string(data) != `{"cookies":[]}` {
		t.Errorf("an empty jar is %s, error %v", data, err)
	}
}

func TestJarExpiry(t *testing.T) {
	u := parseURL(t, "https://example.com/")
	soon := func(c http.Cookie) time.Duration {
		jar := NewCookieJar()
		c.Name = "a"
		jar.SetCookies(u, []*http.Cookie{&c})
		return time.Until(jar.at(u)[0].expires).Round(time.Minute)
	}
	for _, tt := range []struct {
		c    http.Cookie
		want time.Duration
	}{
		{http.Cookie{MaxAge: 3600}, time.Hour},
		{http.Cookie{MaxAge: 1 << 60}, maxCookieAge},
		{http.Cookie{Expires: time.Now().Add(time.Hour)}, time.Hour},
		{http.Cookie{Expires: time.Now().AddDate(50, 0, 0)}, maxCookieAge},
	} {
		if got := soon(tt.c); got != tt.want {
			t.Errorf("max-age %d, expires %v: lasts %v, want %v", tt.c.MaxAge, tt.c.Expires, got, tt.want)
		}
	}
	// A cookie disappears when its time has come.
	jar := NewCookieJar()
	jar.SetCookies(u, []*http.Cookie{{Name: "a", Expires: time.Now().Add(50 * time.Millisecond)}, {Name: "b"}})
	before := jar.forScript(u, false)
	time.Sleep(60 * time.Millisecond)
	if after := jar.forScript(u, false); before != "a=; b=" || after != "b=" {
		t.Errorf("got %q, then %q", before, after)
	}
}

func TestJarOrderAndLimit(t *testing.T) {
	jar, u := NewCookieJar(), parseURL(t, "https://example.com/a/b/c")
	for _, line := range []string{"r=1; path=/", "b=1; path=/a/b", "a=1; path=/a", "s=1; path=/", "r=2; path=/"} {
		jar.store(u, line, false)
	}
	if got := jar.forScript(u, false); got != "b=1; a=1; r=2; s=1" {
		t.Errorf("got %q", got)
	}
	for i := range 2 * maxCookies {
		jar.store(u, fmt.Sprintf("n%d=1; path=/", i), false)
	}
	jar.store(u, "r=3; path=/", false) // can still change
	jar.store(parseURL(t, "https://other.com/"), "o=1", false)
	if got := jar.at(u); len(got) != maxCookies || got[2].value != "3" {
		t.Errorf("%d cookies, the third is %v", len(got), got[2])
	}
	if got := jar.forScript(parseURL(t, "https://other.com/"), false); got != "o=1" {
		t.Errorf("the other site has %q", got)
	}
	jar.store(u, "r=; path=/; max-age=0", false)
	jar.store(u, "last=1; path=/", false)
	if got := jar.forScript(u, false); !strings.HasSuffix(got, "last=1") || strings.Contains(got, "r=3") {
		t.Errorf("no room after a cookie was removed: %q", got)
	}
}

// An http.Client must not get or set what net/http cannot express, nor
// anything that would change the meaning of a header.
func TestJarForClients(t *testing.T) {
	jar, u := NewCookieJar(), parseURL(t, "https://example.com/")
	jar.store(u, "flag", false)
	jar.store(u, `q="x"`, false)
	jar.store(u, `one="`, false)
	jar.SetCookies(u, []*http.Cookie{
		{Name: "a", Value: "b c", Quoted: true}, {Name: "x=y", Value: "1"}, {Name: "x", Value: "1; y=2"}, {Name: "x\n", Value: "1"},
		{Name: "x", Value: "1", Path: "/\r"}, {Name: "__Host-x", Value: "1"}, {}, {Name: "none", SameSite: http.SameSiteNoneMode},
	})
	if got := jar.forScript(u, false); got != `flag; q="x"; one="; a="b c"; none=` {
		t.Errorf("got %s", got)
	}
	list := jar.Cookies(u)
	if len(list) != 4 || !list[0].Quoted || list[0].Value != "x" || list[1].Quoted || list[1].Value != `"` || list[2].Value != "b c" {
		t.Errorf("got %q", pairs(list))
	}
	if got := jar.at(u)[4].sameSite; got != http.SameSiteLaxMode {
		t.Errorf("SameSite=None without Secure is %v", got)
	}
}

func TestJarConcurrently(t *testing.T) {
	jar := NewCookieJar()
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			u := parseURL(t, fmt.Sprintf("https://h%d.example.com/", i%2))
			for n := range 50 {
				jar.store(u, fmt.Sprintf("c%d=%d", i, n), false)
				jar.forScript(u, false)
				data, err := json.Marshal(jar)
				if err == nil {
					err = json.Unmarshal(data, NewCookieJar())
				}
				if err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	if n := len(jar.at(parseURL(t, "https://h0.example.com/"))); n != 4 {
		t.Errorf("%d cookies", n)
	}
}

func TestJarIsShared(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			http.SetCookie(w, &http.Cookie{Name: "sid", Value: "1", HttpOnly: true, Path: "/"})
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, "<p>%s</p>", r.Header.Get("Cookie"))
	}))
	defer srv.Close()
	text := func(b *Browser, path string) string {
		t.Helper()
		p, err := b.Open(t.Context(), srv.URL+path)
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		got, err := p.Eval("document.cookie = 'js=1'; document.querySelector('p').textContent")
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	alone := &Browser{AllowPrivateNetwork: true}
	text(alone, "/login")
	if got := text(alone, "/"); got != "" {
		t.Errorf("without a jar, the next page sends %q", got)
	}
	shared := &Browser{AllowPrivateNetwork: true, Jar: NewCookieJar()}
	text(shared, "/login")
	const want = "sid=1; js=1"
	if got := text(shared, "/"); got != want {
		t.Errorf("the next page sends %q, want %q", got, want)
	}
	data, err := json.Marshal(shared.Jar)
	if err != nil {
		t.Fatal(err)
	}
	var restored CookieJar
	if err := json.Unmarshal(data, &restored); err != nil {
		t.Fatal(err)
	}
	if got := text(&Browser{AllowPrivateNetwork: true, Jar: &restored}, "/"); got != want {
		t.Errorf("a page with the saved jar sends %q, want %q", got, want)
	}
	res, err := (&http.Client{Jar: &restored}).Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if got := cookieHeader(restored.at(res.Request.URL), func(cookie) bool { return true }); res.Request.Header.Get("Cookie") != got || got != want {
		t.Errorf("a client sends %q, want %q", res.Request.Header.Get("Cookie"), want)
	}
}

// A public suffix can lie below a name that is none. A cookie for that name
// would reach other sites.
func TestJarKeepsSitesApart(t *testing.T) {
	jar, from := NewCookieJar(), parseURL(t, "https://a.s3.amazonaws.com/")
	for _, domain := range []string{"amazonaws.com", "s3.amazonaws.com", "com"} {
		jar.store(from, "bad=1; domain="+domain, false)
	}
	jar.store(from, "good=1; domain=a.s3.amazonaws.com", false)
	data, err := json.Marshal(jar)
	if err != nil {
		t.Fatal(err)
	}
	loaded := NewCookieJar()
	if err := json.Unmarshal(data, loaded); err != nil {
		t.Fatal(err)
	}
	for _, j := range []*CookieJar{jar, loaded} {
		for u, want := range map[string]string{
			from.String(): "good=1", "https://x.a.s3.amazonaws.com/": "good=1", "https://b.s3.amazonaws.com/": "", "https://amazonaws.com/": "", "https://www.amazonaws.com/": "",
		} {
			if got := j.forScript(parseURL(t, u), false); got != want {
				t.Errorf("%s gets %q, want %q", u, got, want)
			}
		}
	}
}

// Cookies without a name replace each other whatever their values are.
func TestJarProtectsNamelessCookies(t *testing.T) {
	u := parseURL(t, "https://example.com/")
	for _, line := range []string{"other", "=a=1", "other; max-age=0"} {
		jar := NewCookieJar()
		jar.store(u, "token; HttpOnly; Secure", false)
		jar.storeFromScript(u, line, false)
		jar.store(parseURL(t, "http://example.com/"), line, false)
		if got := jar.at(u); len(got) != 1 || got[0].value != "token" {
			t.Errorf("%s changes the cookies to %v", line, got)
		}
	}
}

// Whatever cookies there are, saving and loading must not change who gets them.
func TestSavingKeepsTheReach(t *testing.T) {
	hosts := []string{
		"amazonaws.com", "s3.amazonaws.com", "a.s3.amazonaws.com", "b.s3.amazonaws.com", "x.a.s3.amazonaws.com", "www.amazonaws.com",
		"a.github.io", "github.io", "city.kawasaki.jp", "kawasaki.jp", "a.b.kawasaki.jp", "www.ck", "a.ck", "b.a.ck",
	}
	rapid.Check(t, func(t *rapid.T) {
		jar := NewCookieJar()
		host := rapid.SampledFrom(hosts)
		for i := range rapid.IntRange(1, 6).Draw(t, "cookies") {
			line := fmt.Sprintf("c%d=1", i)
			if rapid.Bool().Draw(t, "has domain") {
				line += "; domain=" + host.Draw(t, "domain")
			}
			jar.store(parseURL(t, "https://"+host.Draw(t, "host")+"/"), line, false)
		}
		data, err := json.Marshal(jar)
		if err != nil {
			t.Fatal(err)
		}
		loaded := NewCookieJar()
		if err := json.Unmarshal(data, loaded); err != nil {
			t.Fatal(err)
		}
		for _, h := range hosts {
			u := parseURL(t, "https://"+h+"/")
			if got, want := loaded.forScript(u, false), jar.forScript(u, false); got != want {
				t.Fatalf("%s gets %q after loading, %q before", h, got, want)
			}
		}
	})
}
