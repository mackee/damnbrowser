package damnbrowser

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

// maxCookie limits the size of a cookie's name and value in bytes.
const maxCookie = 4096

// maxCookies limits the cookies of a site, such as example.com with all its
// subdomains.
const maxCookies = 180

// maxCookieAge is how long browsers keep a cookie at most.
const maxCookieAge = 400 * 24 * time.Hour

// CookieJar keeps cookies like a browser. Set Browser.Jar to share one between
// pages, so that a login in one of them counts for all. It also implements
// http.CookieJar, so an http.Client can use the same login.
//
// A jar can be saved with encoding/json and loaded again. That includes the
// cookies without an expiry date, which browsers forget when they close, as
// logins often depend on them. Protect the data like a password.
//
// The zero value is an empty jar. It is safe for concurrent use and must not be
// copied.
type CookieJar struct {
	mu sync.Mutex
	// sites has the cookies of each site in the order of their creation.
	sites map[string][]cookie
}

var _ http.CookieJar = (*CookieJar)(nil)

type cookie struct {
	name, value  string
	domain, path string
	// hostOnly is set if subdomains do not get the cookie.
	hostOnly, secure, httpOnly bool
	sameSite                   http.SameSite
	// expires is zero for a session cookie.
	expires time.Time
}

// NewCookieJar returns an empty jar.
func NewCookieJar() *CookieJar { return &CookieJar{} }

// SetCookies implements http.CookieJar. It ignores cookies that a browser would
// not accept from u.
func (j *CookieJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	for _, k := range cookies {
		c := *k
		if c.Quoted {
			c.Value = `"` + c.Value + `"`
		}
		j.set(u, &c, false)
	}
}

// Cookies implements http.CookieJar. As the interface has no room for more, the
// result has only names and values, and an http.Client does not respect
// SameSite.
func (j *CookieJar) Cookies(u *url.URL) []*http.Cookie {
	var out []*http.Cookie
	for _, k := range j.at(u) {
		if k.name == "" {
			continue // net/http cannot send it
		}
		c := &http.Cookie{Name: k.name, Value: k.value}
		if n := len(k.value); n > 1 && k.value[0] == '"' && k.value[n-1] == '"' {
			c.Value, c.Quoted = k.value[1:n-1], true
		}
		out = append(out, c)
	}
	return out
}

// savedCookie is a cookie in JSON.
type savedCookie struct {
	Name  string `json:"name"`
	Value string `json:"value"`
	// Raw has the name and the value if they are not UTF-8.
	Raw      *[2][]byte `json:"raw,omitempty"`
	Domain   string     `json:"domain"`
	HostOnly bool       `json:"hostOnly,omitempty"`
	Path     string     `json:"path"`
	Secure   bool       `json:"secure,omitempty"`
	HTTPOnly bool       `json:"httpOnly,omitempty"`
	SameSite string     `json:"sameSite,omitempty"`
	Expires  time.Time  `json:"expires,omitzero"`
}

type savedJar struct {
	Cookies []savedCookie `json:"cookies"`
}

var sameSiteNames = map[string]http.SameSite{
	"lax": http.SameSiteLaxMode, "strict": http.SameSiteStrictMode, "none": http.SameSiteNoneMode,
}

// MarshalJSON returns all cookies that have not expired.
func (j *CookieJar) MarshalJSON() ([]byte, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	saved := savedJar{Cookies: []savedCookie{}}
	for _, site := range slices.Sorted(maps.Keys(j.sites)) {
		for _, k := range j.current(site) {
			s := savedCookie{
				Name: k.name, Value: k.value, Domain: k.domain, HostOnly: k.hostOnly, Path: k.path,
				Secure: k.secure, HTTPOnly: k.httpOnly, Expires: k.expires,
			}
			if !utf8.ValidString(k.name + k.value) {
				s.Name, s.Value, s.Raw = "", "", &[2][]byte{[]byte(k.name), []byte(k.value)}
			}
			for name, mode := range sameSiteNames {
				if mode == k.sameSite {
					s.SameSite = name
				}
			}
			saved.Cookies = append(saved.Cookies, s)
		}
	}
	return json.Marshal(saved)
}

// UnmarshalJSON replaces the cookies of the jar. It leaves out those that have
// expired or that a browser would not accept.
func (j *CookieJar) UnmarshalJSON(data []byte) error {
	var saved savedJar
	if err := json.Unmarshal(data, &saved); err != nil {
		return err
	}
	var loaded CookieJar
	for _, s := range saved.Cookies {
		if s.Raw != nil {
			s.Name, s.Value = string(s.Raw[0]), string(s.Raw[1])
		}
		k := &http.Cookie{
			Name: s.Name, Value: s.Value, Path: s.Path, Secure: s.Secure, HttpOnly: s.HTTPOnly,
			SameSite: sameSiteNames[s.SameSite], Expires: s.Expires,
		}
		if !s.HostOnly {
			k.Domain = s.Domain
		}
		host := s.Domain
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		loaded.set(&url.URL{Scheme: "https", Host: host}, k, false)
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.sites = loaded.sites
	return nil
}

// current removes the expired cookies of a site and returns the others.
func (j *CookieJar) current(site string) []cookie {
	now := time.Now()
	list := slices.DeleteFunc(j.sites[site], func(k cookie) bool { return !k.expires.IsZero() && !k.expires.After(now) })
	if len(list) == 0 {
		delete(j.sites, site)
		return nil
	}
	j.sites[site] = list
	return list
}

// at returns the cookies for a URL in the order in which they are sent.
func (j *CookieJar) at(u *url.URL) []cookie {
	host := jarHost(u)
	if host == "" {
		return nil
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	var out []cookie
	for _, k := range j.current(siteOf(host)) {
		if k.reaches(host) && within(u.Path, k.path) && (!k.secure || isSecure(u)) {
			out = append(out, k)
		}
	}
	slices.SortStableFunc(out, func(a, b cookie) int { return len(b.path) - len(a.path) })
	return out
}

// reaches reports whether the cookie is for the host.
func (k cookie) reaches(host string) bool {
	return host == k.domain || !k.hostOnly && isSubdomain(host, k.domain)
}

func isSubdomain(host, domain string) bool { return strings.HasSuffix(host, "."+domain) }

// within reports whether a cookie with the path dir is for the path p.
func within(p, dir string) bool {
	if p == "" {
		p = "/"
	}
	rest, ok := strings.CutPrefix(p, dir)
	return ok && (rest == "" || rest[0] == '/' || strings.HasSuffix(dir, "/"))
}

// forOthers reports whether the cookie is also for pages of other sites that show
// its own in an iframe.
func (k cookie) forOthers() bool { return k.sameSite == http.SameSiteNoneMode }

// store applies a Set-Cookie line of a response from u. If that is shown in a
// page of another site, only cookies for this purpose count.
func (j *CookieJar) store(u *url.URL, line string, foreign bool) {
	if k := parseCookie(line); k != nil && (!foreign || k.Secure && k.SameSite == http.SameSiteNoneMode) {
		j.set(u, k, false)
	}
}

// storeFromScript applies an assignment to document.cookie. Scripts cannot
// touch cookies that are HttpOnly.
func (j *CookieJar) storeFromScript(u *url.URL, line string, foreign bool) {
	if k := parseCookie(line); k != nil && !k.HttpOnly && (!foreign || k.Secure && k.SameSite == http.SameSiteNoneMode) {
		j.set(u, k, true)
	}
}

// forScript returns the value of document.cookie.
func (j *CookieJar) forScript(u *url.URL, foreign bool) string {
	return cookieHeader(j.at(u), func(k cookie) bool { return !k.httpOnly && (!foreign || k.forOthers()) })
}

// set adds, replaces or removes a cookie as RFC 6265 and its draft successor
// say, or ignores it if they do not allow it.
func (j *CookieJar) set(u *url.URL, c *http.Cookie, script bool) {
	host := jarHost(u)
	domain, hostOnly := cookieDomain(host, c.Domain)
	if domain == "" || !isValid(c) {
		return
	}
	k := cookie{
		name: c.Name, value: c.Value, domain: domain, path: c.Path, hostOnly: hostOnly,
		secure: c.Secure, httpOnly: c.HttpOnly, sameSite: c.SameSite,
	}
	if !strings.HasPrefix(k.path, "/") {
		k.path = defaultPath(u.Path)
	}
	if k.sameSite == http.SameSiteNoneMode && !k.secure {
		k.sameSite = http.SameSiteLaxMode
	}
	now := time.Now()
	remove := c.MaxAge < 0
	switch latest := now.Add(maxCookieAge); {
	case c.MaxAge > 0:
		k.expires = now.Add(time.Duration(min(c.MaxAge, int(maxCookieAge/time.Second))) * time.Second)
	case c.MaxAge == 0 && !c.Expires.IsZero():
		remove = !c.Expires.After(now)
		k.expires = c.Expires
		if latest.Before(k.expires) {
			k.expires = latest
		}
	}

	// Whoever controls a connection without encryption must not be able to set
	// or replace Secure cookies.
	insecure := !isSecure(u)
	if insecure && k.secure {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	site := siteOf(host)
	list := j.current(site)
	for _, old := range list {
		if (script && old.httpOnly || insecure && old.secure) && k.covers(old, host, u.Path) {
			return
		}
	}
	i := slices.IndexFunc(list, k.replaces)
	switch {
	case i >= 0 && remove:
		list = slices.Delete(list, i, i+1)
	case i >= 0:
		list[i] = k
	case remove || len(list) >= maxCookies:
		return
	default:
		list = append(list, k)
	}
	if j.sites == nil {
		j.sites = map[string][]cookie{}
	}
	j.sites[site] = list
}

// replaces reports whether k takes the place of the old cookie in the jar.
func (k cookie) replaces(old cookie) bool {
	return old.name == k.name && old.domain == k.domain && old.path == k.path
}

// covers reports whether the new cookie k, which comes from the given host and
// path, would replace the old one or be sent along with it under the same name.
// The old one need not be visible there, as k can name another path and a
// parent domain.
func (k cookie) covers(old cookie, host, path string) bool {
	return k.replaces(old) || k.sentName() == old.sentName() &&
		(within(path, old.path) || within(k.path, old.path)) &&
		(old.reaches(host) || old.reaches(k.domain) || !k.hostOnly && isSubdomain(old.domain, k.domain))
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

// isValid reports whether browsers accept the cookie apart from its domain.
func isValid(c *http.Cookie) bool {
	control := func(r rune) bool { return r < ' ' && r != '\t' || r == 0x7f || r == ';' }
	if size := len(c.Name) + len(c.Value); size == 0 || size > maxCookie ||
		strings.ContainsFunc(c.Name+c.Value+c.Path, control) || strings.Contains(c.Name, "=") {
		return false
	}
	lower := strings.ToLower(cookie{name: c.Name, value: c.Value}.sentName())
	secure, host := strings.HasPrefix(lower, "__secure-"), strings.HasPrefix(lower, "__host-")
	return !(secure || host) || c.Name != "" && c.Secure && (!host || c.Domain == "" && c.Path == "/")
}

// cookieDomain returns the domain of a cookie that a host sets with a Domain
// attribute, or "" if it must not.
func cookieDomain(host, attribute string) (domain string, hostOnly bool) {
	if attribute == "" {
		return host, true
	}
	domain = strings.ToLower(strings.TrimPrefix(attribute, "."))
	switch {
	case host == "" || domain == "":
		return "", false
	case isIP(host):
		// Browsers do not ignore a leading dot here.
		if attribute != host {
			return "", false
		}
		return host, true
	case isPublicSuffix(domain) && domain == host:
		return host, true
	case isPublicSuffix(domain):
		return "", false
	case domain != host && !isSubdomain(host, domain), siteOf(domain) != siteOf(host):
		// The sites differ if a public suffix lies between the two names, such as
		// s3.amazonaws.com between a.s3.amazonaws.com and amazonaws.com.
		return "", false
	}
	return domain, false
}

func isPublicSuffix(domain string) bool {
	suffix, _ := publicsuffix.PublicSuffix(domain)
	return suffix == domain
}

// siteOf returns the key of a host in CookieJar.sites.
func siteOf(host string) string {
	if !isIP(host) {
		if site, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil {
			return site
		}
	}
	return host
}

// defaultPath returns the path of a cookie that does not name one.
func defaultPath(p string) string {
	if i := strings.LastIndex(p, "/"); i > 0 && p[0] == '/' {
		return p[:i]
	}
	return "/"
}

// jarHost returns the one form that the jar has for all spellings of a host, or
// "" if there can be no cookies for u.
func jarHost(u *url.URL) string {
	if u.Scheme != "http" && u.Scheme != "https" {
		return ""
	}
	host, err := idna.Punycode.ToASCII(strings.TrimSuffix(u.Hostname(), "."))
	if err != nil {
		return ""
	}
	return strings.ToLower(host)
}

// isSecure reports whether browsers trust the connection to u, which they also
// do for the local host.
func isSecure(u *url.URL) bool {
	host := strings.ToLower(u.Hostname())
	ip, err := netip.ParseAddr(host)
	return u.Scheme == "https" || host == "localhost" || strings.HasSuffix(host, ".localhost") || err == nil && ip.IsLoopback()
}

func isIP(host string) bool {
	_, err := netip.ParseAddr(host)
	return err == nil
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
// cannot be read. The parser of net/http drops values that browsers accept,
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
			c.SameSite = sameSiteNames[strings.ToLower(value)]
		}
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
	if isIP(x) || isIP(y) {
		return false
	}
	x, errX := publicsuffix.EffectiveTLDPlusOne(x)
	y, errY := publicsuffix.EffectiveTLDPlusOne(y)
	return errX == nil && errY == nil && x == y
}
