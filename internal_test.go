package damnbrowser

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func TestModuleNameRoundTrip(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "scheme")
		host := rapid.StringMatching(`[a-z0-9.-]{1,12}(:[0-9]{1,5})?`).Draw(t, "host")
		path := rapid.StringMatching(`(/[a-zA-Z0-9._~@:-]{0,6}){0,4}(\?[a-z=&/:]{0,8})?`).Draw(t, "path")
		u := scheme + "://" + host + path
		name := moduleName(u)
		if strings.Contains(name, "//") || strings.HasSuffix(name, "/") {
			t.Fatalf("module name %q has an empty segment, which the engine drops", name)
		}
		if got := moduleURL(name); got != u {
			t.Fatalf("moduleURL(moduleName(%q)) = %q", u, got)
		}
		// Static imports of absolute URLs reach the loader as they are.
		if got := moduleURL(u); got != u {
			t.Fatalf("moduleURL(%q) = %q", u, got)
		}
	})
	if name, u := moduleName("bare"), moduleURL("bare"); name != "bare" || u != "bare" {
		t.Errorf("a bare name became %q and %q", name, u)
	}
}

// addressIn draws an address with the prefix's network bits.
func addressIn(t *rapid.T, prefix netip.Prefix) netip.Addr {
	b := prefix.Addr().AsSlice()
	for i := prefix.Bits(); i < len(b)*8; i++ {
		if rapid.Bool().Draw(t, "bit") {
			b[i/8] |= 1 << (7 - i%8)
		}
	}
	addr, _ := netip.AddrFromSlice(b)
	return addr
}

func TestModuleLimit(t *testing.T) {
	defer func(n int) { maxModules = n }(maxModules)
	maxModules = 900
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			w.Write([]byte("//" + strings.Repeat("x", 300)))
		}
	}))
	defer srv.Close()
	p, err := (&Browser{AllowPrivateNetwork: true}).Open(t.Context(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	// A module is kept once, however it is named, and the third one is too much.
	for _, tt := range []struct {
		path string
		ok   bool
	}{{"/a.js", true}, {"/a.js", true}, {"/b.js", true}, {"/c.js", false}} {
		if _, err := p.doc.moduleSource(srv.URL + tt.path); (err == nil) != tt.ok {
			t.Errorf("%s: got error %v", tt.path, err)
		}
	}
}

func TestBodyLimit(t *testing.T) {
	defer func(n int64) { maxBody = n }(maxBody)
	maxBody = 100
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(strings.Repeat("x", len(r.URL.Path)*10)))
	}))
	defer srv.Close()
	b := &Browser{AllowPrivateNetwork: true}
	for path, ok := range map[string]bool{"/123456789": true, "/1234567890": false} {
		p, err := b.Open(t.Context(), srv.URL+path)
		if (err == nil) != ok {
			t.Errorf("a body of %d bytes with a limit of %d: got error %v", len(path)*10, maxBody, err)
		}
		if err == nil {
			p.Close()
		}
	}
}

func TestNonPublicAddresses(t *testing.T) {
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
		"192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
		"::1/128", "::/128", "fc00::/7", "fe80::/10", "ff00::/8", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16",
		"168.63.129.16/32", "::/96", "100::/64", "fec0::/10", "4000::/3", "2001::/23", "2001:db8::/32", "3fff::/20",
	} {
		t.Run(s, func(t *testing.T) {
			prefix := netip.MustParsePrefix(s)
			rapid.Check(t, func(t *rapid.T) {
				addr := addressIn(t, prefix)
				if isPublic(addr.String()) {
					t.Fatalf("%s is public", addr)
				}
				if addr.Is4() {
					if mapped := "::ffff:" + addr.String(); isPublic(mapped) {
						t.Fatalf("%s is public", mapped)
					}
				} else if zoned := addr.String() + "%en0"; isPublic(zoned) {
					t.Fatalf("%s is public", zoned)
				}
			})
		})
	}
}

func TestPublicAddresses(t *testing.T) {
	// The neighbors of the blocked ranges, and ranges that are all public.
	for _, ip := range []string{
		"1.0.0.0", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0",
		"169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0", "192.0.1.0", "192.167.255.255", "192.169.0.0",
		"198.17.255.255", "198.20.0.0", "223.255.255.255", "2001:4860:4860::8888", "2003::1", "::ffff:8.8.8.8",
		"168.63.129.15", "168.63.129.17", "2001:200::", "2001:db7::1", "2001:db9::1", "3ffe::1",
	} {
		if !isPublic(ip) {
			t.Errorf("%s is not public", ip)
		}
	}
	rapid.Check(t, func(t *rapid.T) {
		for _, s := range []string{"8.0.0.0/8", "2600::/12"} {
			if addr := addressIn(t, netip.MustParsePrefix(s)); !isPublic(addr.String()) {
				t.Fatalf("%s is not public", addr)
			}
		}
	})
	for _, bad := range []string{"", "example.com", "1.2.3", "8.8.8.8:80"} {
		if isPublic(bad) {
			t.Errorf("%q is public", bad)
		}
	}
}
