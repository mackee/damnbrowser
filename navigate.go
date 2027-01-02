package damnbrowser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"

	spidermonkey "github.com/goccy/go-spidermonkey"
	"github.com/goccy/go-spidermonkey/compat/web"
)

// maxNavigations limits how often a page can go to another document during one
// call, as some pages reload themselves forever.
const maxNavigations = 10

// navigation is a request to leave a document. js/src/page.ts describes the
// fields that come from there.
type navigation struct {
	URL         string  `json:"url"`
	From        string  `json:"from"`
	Body        *string `json:"body"`
	ContentType string  `json:"contentType"`
	Replace     bool    `json:"replace"`
	Reload      bool    `json:"reload"`
	Delta       int     `json:"delta"`
	Target      string  `json:"target"`
	Window      int     `json:"window"`
	// user is set if the user opens the URL. Otherwise by is the document that
	// wants it, and page its URL then.
	user bool
	by   *document
	page *url.URL
}

// visit is a document in the history of a page. Its own entries differ in the
// fragment or come from history.pushState.
type visit struct {
	Entries []entry `json:"entries"`
	Index   int     `json:"index"`
}

type entry struct {
	State json.RawMessage `json:"state"`
	Href  string          `json:"href"`
}

// Goto opens another URL in the page, as if the user had typed it into the
// address bar. It keeps cookies, storage and history. If it fails, the page
// stays where it was. The error is ErrStayed if the page asked for that.
func (p *Page) Goto(url string) error {
	if p.frame != nil {
		return fmt.Errorf("damnbrowser: go to %s: the page is in an iframe", url)
	}
	if err := p.visitURL(url); err != nil {
		return fmt.Errorf("damnbrowser: go to %s: %w", url, err)
	}
	return nil
}

// visitURL loads a URL for the user and follows the page where it leads to.
func (p *Page) visitURL(url string) error {
	if _, err := p.load(navigation{URL: url, user: true}); err != nil {
		return err
	}
	left := maxNavigations
	return p.settle(&left)
}

// settle goes where the document wants to go and runs its scripts.
func (p *Page) settle(left *int) error {
	for {
		if nav := p.next; nav != nil {
			p.next = nil
			if *left == 0 {
				p.log.Warn("page not left: it goes from one document to the next without end", "to", address(nav.URL))
			} else {
				*left--
				if _, err := p.load(*nav); err != nil {
					return fmt.Errorf("load %s: %w", address(nav.URL), err)
				}
			}
		}
		if err := p.doc.resume(); err != nil || p.next == nil {
			return err
		}
	}
}

// address names a URL in a message without the parts that can hold secrets.
func address(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return "an invalid URL"
	}
	return (&url.URL{Scheme: u.Scheme, Host: u.Host, Path: u.Path}).String()
}

// navigate notes where the document wants to go, or wants a frame or the page
// around it to go. They go there when none of their code is running. It reports
// false if that would open another window.
func (d *document) navigate(request string) (bool, error) {
	var nav navigation
	if err := json.Unmarshal([]byte(request), &nav); err != nil {
		return false, err
	}
	nav.by, nav.page = d, d.location(nav.From)
	to := d.destination(nav)
	if to == nil {
		return false, nil
	}
	// Page code can get at the request, for example by replacing JSON.stringify.
	if to != d.page && (nav.Reload || nav.Delta != 0) {
		return false, errors.New("only the document itself can reload or go through its history")
	}
	if nav.Body != nil && d.denied.forms {
		return false, errors.New("the sandbox of the iframe does not allow forms")
	}
	if to != d.page && !d.mayNavigate(to) {
		d.page.log.Warn("page not left: an iframe may not do that", "to", address(nav.URL), "iframe", address(d.url.String()))
		return true, nil
	}
	to.next = &nav
	return true, nil
}

// location returns the current URL of the document, which it can change within
// its origin.
func (d *document) location(href string) *url.URL {
	if u, err := url.Parse(href); err == nil && sameOrigin(u, d.site) {
		return u
	}
	return d.site
}

// trip is a navigation that is ready to go.
type trip struct {
	nav    navigation
	sender sender
	// req is nil for the HTML in an iframe element.
	req *http.Request
	// target and index say where a navigation in the history leads.
	target, index int
}

// plan prepares a navigation. It returns nil if it leads nowhere.
func (p *Page) plan(nav navigation) (*trip, error) {
	t := &trip{target: p.current}
	if nav.Delta != 0 {
		if t.target, t.index = p.traverse(nav.Delta); t.target < 0 {
			return nil, nil
		}
		nav.URL = p.visits[t.target].Entries[t.index].Href
	}
	t.nav = nav
	t.sender = sender{use: navigating, above: p.above()}
	if !nav.user {
		t.sender.page, t.sender.quiet, t.sender.opaque = nav.page, nav.From == "", nav.by.opaque
	}
	if p.frame != nil {
		if nav.URL == srcdocURL {
			return t, nil
		}
		t.sender.admit = p.admit()
	}
	var err error
	if nav.Body == nil {
		t.req, err = http.NewRequest(http.MethodGet, nav.URL, nil)
	} else if t.req, err = http.NewRequest(http.MethodPost, nav.URL, strings.NewReader(*nav.Body)); err == nil {
		t.req.Header.Set("Content-Type", nav.ContentType)
	}
	return t, err
}

// load replaces the document of the page. It reports false if the response is
// not a document, such as a download, and the page stays.
func (p *Page) load(nav navigation) (bool, error) {
	t, err := p.plan(nav)
	if err != nil || t == nil {
		return false, err
	}
	if ok, err := p.mayLeave(); err != nil {
		return false, err
	} else if !ok {
		if nav.user {
			return false, ErrStayed
		}
		return false, nil
	}
	body, res, err := p.read(p.ctx, t.sender, t.req)
	if err != nil {
		// The error of the client names the whole URL, which can hold form values.
		if e := (*url.Error)(nil); !nav.user && errors.As(err, &e) {
			err = e.Err
		}
		return false, err
	}
	return p.install(t, body, res)
}

// install puts the document of a response in place of the current one. res is
// nil for the HTML in an iframe element.
func (p *Page) install(t *trip, body []byte, res *http.Response) (bool, error) {
	nav := t.nav
	d := &document{page: p, exchanges: map[string]*exchange{}}
	var contentType string
	if res == nil {
		around := p.frame.parent
		d.url, d.site, d.opaque, d.fallback = &url.URL{Scheme: "about", Opaque: "srcdoc"}, around.site, around.opaque, p.frame.base
		d.status, d.header, d.policies = http.StatusOK, http.Header{}, slices.Clone(around.policies)
		contentType = "text/html; charset=utf-8"
	} else {
		if !nav.user && !isDocument(res) {
			p.log.Warn("page not left: the response is not a document", "from", address(res.Request.URL.String()))
			return false, nil
		}
		final := *res.Request.URL
		if final.Fragment == "" {
			if u, err := url.Parse(nav.URL); err == nil {
				final.Fragment, final.RawFragment = u.Fragment, u.RawFragment
			}
		}
		d.url, d.site, d.status, d.header, d.policies = &final, &final, res.StatusCode, res.Header, headerPolicies(res.Header)
		contentType = res.Header.Get("Content-Type")
	}
	if p.frame != nil {
		if err := d.confine(); err != nil {
			return false, err
		}
	}
	source, err := parseDocument(p.ctx, body, contentType)
	if err != nil {
		return false, err
	}
	if p.framing {
		d.policies = append(d.policies, metaPolicies(source)...)
	}

	p.leave()
	p.next = nil
	if nav.Delta != 0 && t.target >= len(p.visits) {
		p.log.Warn("page not left: the entry of the history no longer exists", "to", address(nav.URL))
		return false, nil
	}
	switch {
	case nav.Delta != 0:
		p.current = t.target
		p.visits[t.target].Index = t.index
	case nav.Reload:
	default:
		p.enter(nav.Replace)
	}
	p.arrive(d.url)

	p.tree.documents++
	d.number = p.tree.documents
	d.ctx, d.cancel = context.WithCancel(p.ctx)
	if err := d.start(source, t.sender.referrer(d.site)); err != nil {
		d.close()
		return false, err
	}
	if p.doc != nil {
		p.doc.close()
	}
	p.doc = d
	return true, nil
}

// isDocument reports whether a browser would show the response in place of the
// current document.
func isDocument(res *http.Response) bool {
	if res.StatusCode == http.StatusNoContent || res.StatusCode == http.StatusResetContent {
		return false
	}
	if disposition, _, _ := mime.ParseMediaType(res.Header.Get("Content-Disposition")); disposition == "attachment" {
		return false
	}
	kind, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	return kind == "" || strings.HasPrefix(kind, "text/") || strings.HasSuffix(kind, "xml") || strings.HasSuffix(kind, "json")
}

// leave keeps what the current document leaves to those that follow.
func (p *Page) leave() {
	if p.doc == nil {
		return
	}
	var left struct {
		visit
		// After tells how many entries of later documents there are.
		After   int             `json:"after"`
		Session json.RawMessage `json:"session"`
	}
	raw, err := p.doc.eval("__browser.leave()")
	if err == nil {
		err = json.Unmarshal([]byte(raw), &left)
	}
	if err != nil || left.Index < 0 || left.Index >= len(left.Entries) {
		p.log.Warn("the page's sessionStorage and history were lost", "error", err)
		return
	}
	*p.visits[p.current] = left.visit
	if left.After == 0 {
		p.visits = p.visits[:p.current+1]
	}
	if key := p.doc.sessionKey(); key != "" {
		p.session[key] = left.Session
	}
}

// enter adds a visit after the current entry, or in place of it.
func (p *Page) enter(replace bool) {
	fresh := &visit{Entries: []entry{{State: json.RawMessage("null")}}}
	if len(p.visits) == 0 {
		p.visits = []*visit{fresh}
		return
	}
	v := p.visits[p.current]
	keep := v.Index + 1
	if replace {
		keep--
	}
	v.Entries, v.Index = v.Entries[:keep], max(keep-1, 0)
	if keep > 0 {
		p.current++
	}
	p.visits = append(p.visits[:p.current], fresh)
}

// arrive notes the URL of the document that is loaded for the current entry. If
// a redirect leads an entry of the history to another origin, the document must
// not see the state and the URLs of the other entries, so it gets a visit of its
// own.
func (p *Page) arrive(u *url.URL) {
	v, i := p.visits[p.current], p.visits[p.current].Index
	if old, err := url.Parse(v.Entries[i].Href); v.Entries[i].Href != "" && (err != nil || !sameOrigin(old, u)) {
		var split []*visit
		if i > 0 {
			split = append(split, &visit{Entries: v.Entries[:i:i], Index: i - 1})
		}
		at := p.current + len(split)
		v = &visit{Entries: []entry{{State: json.RawMessage("null")}}}
		split = append(split, v)
		if rest := p.visits[p.current].Entries[i+1:]; len(rest) > 0 {
			split = append(split, &visit{Entries: rest})
		}
		p.visits = slices.Replace(p.visits, p.current, p.current+1, split...)
		p.current = at
	}
	v.Entries[v.Index].Href = href(u)
}

// traverse returns the visit and the entry that are delta entries before the
// first or after the last entry of the current visit, or -1.
func (p *Page) traverse(delta int) (target, index int) {
	target = p.current
	for delta != 0 {
		step := 1
		if delta < 0 {
			step = -1
		}
		target += step
		if target < 0 || target >= len(p.visits) {
			return -1, 0
		}
		n := len(p.visits[target].Entries)
		switch {
		case delta < 0 && n+delta >= 0:
			return target, n + delta
		case delta > 0 && delta <= n:
			return target, delta - 1
		}
		delta -= step * n
	}
	return -1, 0
}

// start creates the interpreter and builds the document in it.
func (d *document) start(source, referrer string) error {
	p := d.page
	console := &logWriter{log: p.log}
	memory := 1 << 30
	if p.frame != nil {
		memory = frameMemory
	}
	js, err := spidermonkey.New(spidermonkey.Config{MaxMemoryBytes: memory, Stdout: console, Stderr: console})
	if err != nil {
		return err
	}
	d.js = js
	if d.web, err = web.Install(js); err != nil {
		return err
	}
	carried := struct {
		visit
		Before   int             `json:"before"`
		After    int             `json:"after"`
		Session  json.RawMessage `json:"session,omitempty"`
		Referrer string          `json:"referrer"`
		Frame    *frameInfo      `json:"frame,omitempty"`
	}{visit: *p.visits[p.current], Session: p.session[d.sessionKey()], Referrer: referrer, Frame: d.info()}
	for i, v := range p.visits {
		switch {
		case i < p.current:
			carried.Before += len(v.Entries)
		case i > p.current:
			carried.After += len(v.Entries)
		}
	}
	args, err := json.Marshal(carried)
	if err != nil {
		return err
	}
	return d.boot(source, args)
}

// href writes a URL as browsers do, which leave more characters of a fragment
// as they are than package url.
func href(u *url.URL) string {
	raw := u.RawFragment
	if raw == "" || strings.ContainsFunc(raw, func(r rune) bool { return r <= ' ' || r > '~' || strings.ContainsRune("\"<>`", r) }) {
		return u.String()
	}
	before := *u
	before.Fragment, before.RawFragment = "", ""
	return before.String() + "#" + raw
}
