package damnbrowser

import (
	"net/http"
	"net/http/cookiejar"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

// maxCookie limits the size of a cookie's name and value in bytes.
const maxCookie = 4096

// maxCookieAge is how long browsers keep a cookie at most.
const maxCookieAge = 400 * 24 * time.Hour

// cookies keeps the cookies of a page. A jar of net/http does not tell whether
// a cookie is HttpOnly, Secure or SameSite, so the values in it start with three
// characters that do.
type cookies struct {
	jar *cookiejar.Jar
	// secure has the names of the hosts that have set Secure cookies.
	secure sync.Map
}

type cookie struct {
	name, value string
	httpOnly    bool
	secure      bool
	sameSite    http.SameSite
}

func newCookies() *cookies {
	jar, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List}) // never fails
	return &cookies{jar: jar}
}

// at returns the cookies for a URL.
func (c *cookies) at(u *url.URL) []cookie {
	var out []cookie
	for _, k := range c.jar.Cookies(u) {
		out = append(out, cookie{k.Name, k.Value[3:], k.Value[0] == 'h', k.Value[1] == 's', http.SameSite(k.Value[2] - '0')})
	}
	return out
}

// store applies a Set-Cookie line of a response from u.
func (c *cookies) store(u *url.URL, line string) {
	k := parseCookie(line)
	// Whoever controls a connection without encryption must not be able to set
	// or replace Secure cookies.
	if k == nil || !isSecure(u) && (k.Secure || c.covers(u, k, func(old cookie) bool { return old.secure })) {
		return
	}
	flags := []byte("--")
	if k.HttpOnly {
		flags[0] = 'h'
	}
	if k.Secure {
		flags[1] = 's'
		c.secure.Store(jarHost(u), true)
	}
	k.Value = string(flags) + strconv.Itoa(int(k.SameSite)) + k.Value
	c.jar.SetCookies(u, []*http.Cookie{k})
}

// storeFromScript applies an assignment to document.cookie. Scripts cannot
// touch cookies that are HttpOnly.
func (c *cookies) storeFromScript(u *url.URL, line string) {
	k := parseCookie(line)
	if k == nil || k.HttpOnly || c.covers(u, k, func(old cookie) bool { return old.httpOnly }) {
		return
	}
	c.store(u, line)
}

// jarHost returns the name of the host as the jar has it. The jar takes no
// cookies from a host whose name cannot be converted.
func jarHost(u *url.URL) string {
	host, _ := idna.Punycode.ToASCII(strings.TrimSuffix(u.Hostname(), "."))
	return strings.ToLower(host)
}

// covers reports whether the new cookie k from u would replace a cookie that
// is protected, or be sent along with it under the same name. The cookies that
// k would replace need not be visible at u, as k can name another path and a
// parent domain.
func (c *cookies) covers(u *url.URL, k *http.Cookie, protected func(cookie) bool) bool {
	name := cookie{name: k.Name, value: k.Value}.sentName()
	domain := strings.ToLower(strings.TrimPrefix(k.Domain, "."))
	hosts := []string{u.Host, domain}
	if !isSecure(u) && domain != "" {
		// The new cookie would also be sent to the other hosts of the domain.
		c.secure.Range(func(host, _ any) bool {
			if strings.HasSuffix(host.(string), "."+domain) {
				hosts = append(hosts, host.(string))
			}
			return true
		})
	}
	for _, host := range hosts {
		for _, path := range []string{u.Path, k.Path} {
			if host == "" || path != "" && path[0] != '/' {
				continue
			}
			for _, old := range c.at(&url.URL{Scheme: "https", Host: host, Path: path}) {
				if protected(old) && old.sentName() == name {
					return true
				}
			}
		}
	}
	return false
}

// sentName returns the name that a server sees. A cookie without a name is sent
// as its value alone, which can look like a name and a value.
func (k cookie) sentName() string {
	if k.name != "" {
		return k.name
	}
	name, _, _ := strings.Cut(k.value, "=")
	return strings.Trim(name, " \t") // like servers do
}

// isSecure reports whether browsers trust the connection to u. Like the jar,
// they make an exception for the local host.
func isSecure(u *url.URL) bool {
	host := strings.ToLower(u.Hostname())
	ip, err := netip.ParseAddr(host)
	return u.Scheme == "https" || host == "localhost" || strings.HasSuffix(host, ".localhost") || err == nil && ip.IsLoopback()
}

// forScript returns the value of document.cookie.
func (c *cookies) forScript(u *url.URL) string {
	return cookieHeader(c.at(u), func(k cookie) bool { return !k.httpOnly })
}

func cookieHeader(list []cookie, use func(cookie) bool) string {
	var out []string
	for _, k := range list {
		switch {
		case !use(k):
		case k.name == "":
			out = append(out, k.value)
		default:
			out = append(out, k.name+"="+k.value)
		}
	}
	return strings.Join(out, "; ")
}

// parseCookie parses a Set-Cookie line like RFC 6265 says and returns nil if it
// has to be ignored. The parser of net/http drops values that browsers accept,
// such as JSON.
func parseCookie(line string) *http.Cookie {
	if strings.ContainsFunc(line, func(r rune) bool { return r < ' ' && r != '\t' || r == 0x7f }) {
		return nil
	}
	pair, rest, _ := strings.Cut(line, ";")
	name, value, ok := strings.Cut(pair, "=")
	if !ok {
		name, value = "", pair
	}
	c := &http.Cookie{Name: strings.Trim(name, " \t"), Value: strings.Trim(value, " \t")}
	if size := len(c.Name) + len(c.Value); size == 0 || size > maxCookie {
		return nil
	}
	for attribute := range strings.SplitSeq(rest, ";") {
		key, value, _ := strings.Cut(attribute, "=")
		value = strings.Trim(value, " \t")
		switch strings.ToLower(strings.Trim(key, " \t")) {
		case "path":
			c.Path = value
		case "domain":
			c.Domain = value
		case "secure":
			c.Secure = true
		case "httponly":
			c.HttpOnly = true
		case "expires":
			if t, ok := parseCookieTime(value); ok {
				c.Expires = t
			}
		case "max-age":
			if age, ok := parseMaxAge(value); ok {
				c.MaxAge = age
			}
		case "samesite":
			c.SameSite = map[string]http.SameSite{
				"lax": http.SameSiteLaxMode, "strict": http.SameSiteStrictMode, "none": http.SameSiteNoneMode,
			}[strings.ToLower(value)]
		}
	}
	if c.SameSite == http.SameSiteNoneMode && !c.Secure {
		c.SameSite = http.SameSiteLaxMode
	}
	lower := strings.ToLower(cookie{name: c.Name, value: c.Value}.sentName())
	secure, host := strings.HasPrefix(lower, "__secure-"), strings.HasPrefix(lower, "__host-")
	if (secure || host) && (c.Name == "" || !c.Secure) || host && (c.Domain != "" || c.Path != "/") {
		return nil
	}
	return c
}

func parseCookieTime(s string) (time.Time, bool) {
	for _, layout := range []string{time.RFC1123, "Mon, 02-Jan-2006 15:04:05 MST", "Mon, 02-Jan-06 15:04:05 MST", time.RFC850, time.ANSIC} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// parseMaxAge returns the age as net/http has it, where less than 0 means that
// the cookie has expired.
func parseMaxAge(s string) (int, bool) {
	digits := strings.TrimPrefix(s, "-")
	if digits == "" || strings.Trim(digits, "0123456789") != "" {
		return 0, false
	}
	limit := int(maxCookieAge / time.Second)
	switch age, err := strconv.Atoi(s); {
	case strings.HasPrefix(s, "-") || err == nil && age == 0:
		return -1, true
	case err != nil || age > limit:
		return limit, true
	default:
		return age, true
	}
}

func sameOrigin(a, b *url.URL) bool {
	return a.Scheme == b.Scheme && strings.EqualFold(a.Hostname(), b.Hostname()) && port(a) == port(b)
}

func port(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	return map[string]string{"http": "80", "https": "443"}[u.Scheme]
}

// sameSite reports whether two URLs belong to the same registrable domain, such
// as www.example.com and api.example.com.
func sameSite(a, b *url.URL) bool {
	if a.Scheme != b.Scheme {
		return false
	}
	x, y := strings.ToLower(a.Hostname()), strings.ToLower(b.Hostname())
	if x == y {
		return true
	}
	if _, err := netip.ParseAddr(x); err == nil {
		return false
	}
	if _, err := netip.ParseAddr(y); err == nil {
		return false
	}
	x, errX := publicsuffix.EffectiveTLDPlusOne(x)
	y, errY := publicsuffix.EffectiveTLDPlusOne(y)
	return errX == nil && errY == nil && x == y
}
