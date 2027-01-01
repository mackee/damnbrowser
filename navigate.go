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
	// user is set if the user opens the URL.
	user bool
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
// stays where it was.
func (p *Page) Goto(url string) error {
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
		if nav := p.doc.next; nav != nil {
			p.doc.next = nil
			if *left == 0 {
				p.log.Warn("page not left: it goes from one document to the next without end", "to", address(nav.URL))
			} else {
				*left--
				if _, err := p.load(*nav); err != nil {
					return fmt.Errorf("load %s: %w", address(nav.URL), err)
				}
			}
		}
		if err := p.doc.resume(); err != nil || p.doc.next == nil {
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

// navigate notes where the document wants to go. It goes there when none of
// its code is running.
func (d *document) navigate(request string) error {
	var nav navigation
	if err := json.Unmarshal([]byte(request), &nav); err != nil {
		return err
	}
	d.next = &nav
	return nil
}

// location returns the current URL of the document, which it can change within
// its origin.
func (d *document) location(href string) *url.URL {
	if u, err := url.Parse(href); err == nil && sameOrigin(u, d.url) {
		return u
	}
	return d.url
}

// load replaces the document of the page. It reports false if the response is
// not a document, such as a download, and the page stays.
func (p *Page) load(nav navigation) (bool, error) {
	target, index := p.current, 0
	if nav.Delta != 0 {
		if target, index = p.traverse(nav.Delta); target < 0 {
			return false, nil
		}
		nav.URL = p.visits[target].Entries[index].Href
	}
	s := sender{use: navigating}
	if !nav.user {
		s.page, s.quiet = p.doc.location(nav.From), nav.From == ""
	}
	var req *http.Request
	var err error
	if nav.Body == nil {
		req, err = http.NewRequest(http.MethodGet, nav.URL, nil)
	} else if req, err = http.NewRequest(http.MethodPost, nav.URL, strings.NewReader(*nav.Body)); err == nil {
		req.Header.Set("Content-Type", nav.ContentType)
	}
	if err != nil {
		return false, err
	}
	body, res, err := p.read(p.ctx, s, req)
	if err != nil {
		// The error of the client names the whole URL, which can hold form values.
		if e := (*url.Error)(nil); !nav.user && errors.As(err, &e) {
			err = e.Err
		}
		return false, err
	}
	if !nav.user && !isDocument(res) {
		p.log.Warn("page not left: the response is not a document", "from", address(res.Request.URL.String()))
		return false, nil
	}
	source, err := parseDocument(body, res.Header.Get("Content-Type"))
	if err != nil {
		return false, err
	}
	final := *res.Request.URL
	if final.Fragment == "" {
		if u, err := url.Parse(nav.URL); err == nil {
			final.Fragment, final.RawFragment = u.Fragment, u.RawFragment
		}
	}

	p.leave()
	switch {
	case nav.Delta != 0:
		p.current = target
		p.visits[target].Index = index
	case nav.Reload:
	default:
		p.enter(nav.Replace)
	}
	p.arrive(&final)

	d := &document{page: p, url: &final, status: res.StatusCode, header: res.Header, exchanges: map[string]*exchange{}}
	d.ctx, d.cancel = context.WithCancel(p.ctx)
	if err := d.start(source, s.referrer(&final)); err != nil {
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
	p.session[storageKey(p.doc.url)] = left.Session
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
	v.Entries[v.Index].Href = u.String()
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
	js, err := spidermonkey.New(spidermonkey.Config{MaxMemoryBytes: 1 << 30, Stdout: console, Stderr: console})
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
	}{visit: *p.visits[p.current], Session: p.session[storageKey(d.url)], Referrer: referrer}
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
