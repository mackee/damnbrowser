package damnbrowser

import (
	"net/http"
	"net/http/cookiejar"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/publicsuffix"
)

// maxCookie limits the size of a cookie's name and value in bytes.
const maxCookie = 4096

// maxCookieAge is how long browsers keep a cookie at most.
const maxCookieAge = 400 * 24 * time.Hour

// cookies keeps the cookies of a page. A jar of net/http does not tell whether
// a cookie is HttpOnly or SameSite, so the values in it start with two
// characters that do.
type cookies struct{ jar *cookiejar.Jar }

type cookie struct {
	name, value string
	httpOnly    bool
	sameSite    http.SameSite
}

func newCookies() *cookies {
	jar, _ := cookiejar.New(&cookiejar.Options{PublicSuffixList: publicsuffix.List}) // never fails
	return &cookies{jar}
}

// at returns the cookies for a URL.
func (c *cookies) at(u *url.URL) []cookie {
	var out []cookie
	for _, k := range c.jar.Cookies(u) {
		out = append(out, cookie{k.Name, k.Value[2:], k.Value[0] == 'h', http.SameSite(k.Value[1] - '0')})
	}
	return out
}

// store applies a Set-Cookie line of a response from u.
func (c *cookies) store(u *url.URL, line string) {
	k := parseCookie(line)
	if k == nil {
		return
	}
	flags := "-"
	if k.HttpOnly {
		flags = "h"
	}
	k.Value = flags + strconv.Itoa(int(k.SameSite)) + k.Value
	c.jar.SetCookies(u, []*http.Cookie{k})
}

// storeFromScript applies an assignment to document.cookie. Scripts cannot
// touch cookies that are HttpOnly.
func (c *cookies) storeFromScript(u *url.URL, line string) {
	k := parseCookie(line)
	if k == nil || k.HttpOnly {
		return
	}
	for _, old := range c.at(u) {
		if old.httpOnly && old.name == k.Name {
			return
		}
	}
	c.store(u, line)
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
	lower := strings.ToLower(c.Name)
	if strings.HasPrefix(lower, "__secure-") && !c.Secure ||
		strings.HasPrefix(lower, "__host-") && (!c.Secure || c.Domain != "" || c.Path != "/") {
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
