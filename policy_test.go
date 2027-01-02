package damnbrowser

import (
	"reflect"
	"testing"
)

func TestMatchesSource(t *testing.T) {
	for _, tt := range []struct {
		source, url string
		want        bool
	}{
		{"*", "https://a.com/", true},
		{"*", "ftp://a.com/", false},
		{"'self'", "http://page.com:8080/x", true},
		{"'SELF'", "https://page.com:8080/", true},
		{"'self'", "http://page.com/", false},
		{"'self'", "http://a.page.com:8080/", false},
		{"'none'", "http://page.com:8080/", false},
		{"'unsafe-inline'", "http://page.com:8080/", false},
		{"https:", "https://a.com/", true},
		{"https:", "http://a.com/", false},
		{"HTTP:", "https://a.com/", true},
		{"a.com", "http://a.com/", true},
		{"a.com", "https://a.com/", true},
		{"a.com", "https://a.com:8443/", false},
		{"A.com", "http://a.COM/", true},
		{"https://a.com", "http://a.com/", false},
		{"https://a.com", "https://b.a.com/", false},
		{"*.a.com", "https://b.a.com/", true},
		{"*.a.com", "https://c.b.a.com/", true},
		{"*.a.com", "https://a.com/", false},
		{"*.a.com", "https://xa.com/", false},
		{"a.com:*", "https://a.com:8443/", true},
		{"a.com:8443", "https://a.com:8443/", true},
		{"a.com:8443", "https://a.com/", false},
		{"http://a.com:80", "https://a.com/", true},
		{"http://[::1]:3000", "http://[::1]:3000/", true},
		{"http://[::1]", "http://[::1]/", true},
		{"a.com/dir/", "http://a.com/dir/x", true},
		{"a.com/dir/", "http://a.com/dir", false},
		{"a.com/dir", "http://a.com/dir/x", false},
		{"a.com/a%20b", "http://a.com/a%20b", true},
		{"a.com/%zz", "http://a.com/%25zz", false},
		{"a.com/", "http://a.com", true},
		{"http://", "http://a.com/", false},
	} {
		self := parseURL(t, "http://page.com:8080/")
		if got := matchesSource(tt.source, parseURL(t, tt.url), self, true); got != tt.want {
			t.Errorf("matchesSource(%s, %s) = %v", tt.source, tt.url, got)
		}
	}
	self := parseURL(t, "https://page.com/")
	if matchesSource("a.com", parseURL(t, "http://a.com/"), self, true) {
		t.Error("an encrypted page allowed a URL that is not")
	}
	if !matchesSource("a.com/dir", parseURL(t, "https://a.com/other"), self, false) {
		t.Error("the path counts after a redirect")
	}
}

func TestParsePolicies(t *testing.T) {
	got := parsePolicies(" ; Frame-Src a  b; frame-src c ;sandbox, , default-src 'none'")
	want := []policy{{"frame-src": {"a", "b"}, "sandbox": {}}, {"default-src": {"'none'"}}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
	meta := metaPolicies(`<meta http-equiv=" Content-Security-Policy" content="frame-src a; frame-ancestors b; sandbox"><meta name=x content=y><body><meta http-equiv=content-security-policy content="frame-src c">`)
	if want := []policy{{"frame-src": {"a"}}}; !reflect.DeepEqual(meta, want) {
		t.Errorf("meta: got %v, want %v", meta, want)
	}
}

func TestParseSandbox(t *testing.T) {
	all := sandbox{origin: true, scripts: true, forms: true, top: true, userTop: true, others: true, modals: true}
	if got := parseSandbox(nil); got != all {
		t.Errorf("empty: %+v", got)
	}
	if got, want := parseSandbox([]string{"Allow-Scripts", "allow-top-navigation-by-user-activation", "allow-modals"}), (sandbox{origin: true, forms: true, top: true, others: true}); got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
	if got, want := (sandbox{forms: true}).and(sandbox{origin: true}), (sandbox{forms: true, origin: true}); got != want {
		t.Errorf("and: got %+v, want %+v", got, want)
	}
}
