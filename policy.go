package damnbrowser

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"golang.org/x/net/html"
)

// policy is a Content-Security-Policy: the values of each directive.
type policy map[string][]string

// parsePolicies reads policies as the header has them, separated by commas.
func parsePolicies(header string) []policy {
	var out []policy
	for text := range strings.SplitSeq(header, ",") {
		p := policy{}
		for directive := range strings.SplitSeq(text, ";") {
			fields := strings.Fields(directive)
			if len(fields) == 0 {
				continue
			}
			// The first of two directives with the same name counts.
			if name := strings.ToLower(fields[0]); p[name] == nil {
				p[name] = append([]string{}, fields[1:]...)
			}
		}
		if len(p) > 0 {
			out = append(out, p)
		}
	}
	return out
}

func headerPolicies(h http.Header) []policy {
	return parsePolicies(strings.Join(h.Values("Content-Security-Policy"), ","))
}

// metaPolicies returns the policies in the head of a page. Some directives only
// count in the header.
func metaPolicies(source string) []policy {
	doc, err := html.Parse(strings.NewReader(source))
	if err != nil {
		return nil
	}
	var out []policy
	for n := range doc.Descendants() {
		if n.Type != html.ElementNode || n.Data != "meta" || n.Parent.Data != "head" {
			continue
		}
		attr := map[string]string{}
		for _, a := range n.Attr {
			attr[a.Key] = a.Val
		}
		if strings.EqualFold(strings.TrimSpace(attr["http-equiv"]), "content-security-policy") {
			for _, p := range parsePolicies(attr["content"]) {
				delete(p, "frame-ancestors")
				delete(p, "sandbox")
				out = append(out, p)
			}
		}
	}
	return out
}

// allowsFrame reports whether a page at self may show u in a frame. The path
// does not count after a redirect, as it would tell the page where that led.
func (p policy) allowsFrame(u, self *url.URL, redirected bool) bool {
	for _, name := range []string{"frame-src", "child-src", "default-src"} {
		if list, ok := p[name]; ok {
			return slices.ContainsFunc(list, func(s string) bool { return matchesSource(s, u, self, !redirected) })
		}
	}
	return true
}

// matchesSource reports whether a source expression of a policy of the page at
// self covers u.
func matchesSource(source string, u, self *url.URL, usePath bool) bool {
	switch lower := strings.ToLower(source); {
	case source == "*":
		return u.Scheme == "http" || u.Scheme == "https" || u.Scheme == self.Scheme
	case lower == "'self'":
		return strings.EqualFold(u.Hostname(), self.Hostname()) && upgrades(self.Scheme, u.Scheme) && upgradesPort(port(self), u)
	case strings.HasPrefix(source, "'"):
		return false
	case strings.HasSuffix(lower, ":") && !strings.Contains(lower, "/"):
		return upgrades(strings.TrimSuffix(lower, ":"), u.Scheme)
	}
	scheme, rest, ok := strings.Cut(source, "://")
	if !ok {
		scheme, rest = self.Scheme, source
	}
	authority, path, hasPath := strings.Cut(rest, "/")
	host, wantPort, hasPort := strings.Cut(authority, ":")
	if strings.HasPrefix(authority, "[") {
		if h, p, err := net.SplitHostPort(authority); err == nil {
			host, wantPort, hasPort = h, p, true
		} else {
			host, hasPort = strings.Trim(authority, "[]"), false
		}
	}
	if !upgrades(strings.ToLower(scheme), u.Scheme) || !matchesHost(strings.ToLower(host), strings.ToLower(u.Hostname())) {
		return false
	}
	switch {
	case hasPort && wantPort == "*":
	case hasPort:
		if !upgradesPort(wantPort, u) {
			return false
		}
	case port(u) != port(&url.URL{Scheme: u.Scheme}):
		return false
	}
	if !hasPath || !usePath {
		return true
	}
	path, err := url.PathUnescape("/" + path)
	if err != nil {
		return false
	}
	at := u.Path
	if at == "" {
		at = "/"
	}
	return at == path || strings.HasSuffix(path, "/") && strings.HasPrefix(at, path)
}

// upgrades reports whether a policy for one scheme covers the other, which is
// the same or its encrypted form.
func upgrades(from, to string) bool { return from == to || from == "http" && to == "https" }

func upgradesPort(want string, u *url.URL) bool {
	return port(u) == want || want == "80" && u.Scheme == "https" && port(u) == "443"
}

func matchesHost(pattern, host string) bool {
	if pattern == "*" {
		return true
	}
	if domain, ok := strings.CutPrefix(pattern, "*."); ok {
		return isSubdomain(host, domain)
	}
	return pattern != "" && pattern == host
}

// framable returns an error if the server of a document does not want it to be
// shown in a frame inside of the given documents.
func framable(u *url.URL, h http.Header, ancestors []*document) error {
	allowed := func(match func(a *url.URL) bool) bool {
		return !slices.ContainsFunc(ancestors, func(a *document) bool { return a.opaque || !match(a.site) })
	}
	decided := false
	for _, p := range headerPolicies(h) {
		list, ok := p["frame-ancestors"]
		if !ok {
			continue
		}
		decided = true
		if !allowed(func(a *url.URL) bool {
			return slices.ContainsFunc(list, func(s string) bool { return matchesSource(s, a, u, false) })
		}) {
			return fmt.Errorf("its Content-Security-Policy only allows frame-ancestors %s", strings.Join(list, " "))
		}
	}
	if decided {
		return nil
	}
	var options []string
	for v := range strings.SplitSeq(strings.Join(h.Values("X-Frame-Options"), ","), ",") {
		if v = strings.ToLower(strings.TrimSpace(v)); v != "" && !slices.Contains(options, v) {
			options = append(options, v)
		}
	}
	known := func(v string) bool { return v == "deny" || v == "sameorigin" || v == "allowall" }
	switch {
	case len(options) > 1 && slices.ContainsFunc(options, known):
		return errors.New("its X-Frame-Options contradict each other")
	case slices.Contains(options, "deny"),
		slices.Contains(options, "sameorigin") && !allowed(func(a *url.URL) bool { return sameOrigin(a, u) }):
		return fmt.Errorf("its X-Frame-Options is %s", options[0])
	}
	return nil
}

// sandbox has what the sandbox attribute of a frame takes away from a document.
type sandbox struct {
	// origin is set if the document counts as from an origin of its own.
	origin, scripts, forms bool
	// top is set if it cannot navigate the whole page, and userTop if it cannot
	// do so after the user did something either.
	top, userTop bool
	// others is set if it cannot navigate other frames.
	others bool
	// modals is set if it cannot show dialogs.
	modals bool
}

// parseSandbox reads the tokens of a sandbox attribute or directive.
func parseSandbox(tokens []string) sandbox {
	denied := func(names ...string) bool {
		return !slices.ContainsFunc(tokens, func(t string) bool { return slices.Contains(names, strings.ToLower(t)) })
	}
	return sandbox{
		origin: denied("allow-same-origin"), scripts: denied("allow-scripts"), forms: denied("allow-forms"),
		top: denied("allow-top-navigation"), userTop: denied("allow-top-navigation", "allow-top-navigation-by-user-activation"),
		others: true, modals: denied("allow-modals"),
	}
}

func (a sandbox) and(b sandbox) sandbox {
	return sandbox{
		a.origin || b.origin, a.scripts || b.scripts, a.forms || b.forms,
		a.top || b.top, a.userTop || b.userTop, a.others || b.others, a.modals || b.modals,
	}
}

// confine applies the rules for documents in frames.
func (d *document) confine() error {
	f := d.page.frame
	if err := framable(d.site, d.header, d.page.ancestors()); err != nil {
		return err
	}
	d.denied = f.flags.and(f.parent.denied)
	for _, p := range d.policies {
		if tokens, ok := p["sandbox"]; ok {
			d.denied = d.denied.and(parseSandbox(tokens))
		}
	}
	d.opaque = d.opaque || d.denied.origin
	return nil
}
