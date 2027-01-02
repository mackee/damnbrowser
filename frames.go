package damnbrowser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	spidermonkey "github.com/goccy/go-spidermonkey"
)

// maxFrames limits the iframes that a page has at the same time, as each runs
// an interpreter of its own.
const maxFrames = 32

// frameMemory limits the memory of the interpreter of an iframe in bytes.
const frameMemory = 512 << 20

// maxMessages limits the messages that wait for a document in bytes.
var maxMessages = 64 << 20

// activation is how long after an action of the user a frame may leave the
// whole page, as in Chrome.
const activation = 5 * time.Second

// frame is what a Page has if it is in an iframe.
type frame struct {
	// parent is the document with the iframe element.
	parent *document
	name   string
	// flags are those of the element when the navigation started.
	flags sandbox
	// srcdoc and base are the HTML of the element and the URL it is relative to.
	srcdoc, base string
	// loading is the document that is on its way.
	loading *loading
	// failed says why the frame is empty.
	failed error
	// settled is set once the frame has loaded something or failed to.
	settled bool
	// announce is set if the element has to get its load event.
	announce bool
	gone     bool
	// acted is when the user last did something in the frame.
	acted time.Time
}

// tree is what a page and all its frames share.
type tree struct {
	// windows has the page and its frames by number, which their scripts use.
	windows map[int]*Page
	last    int
	// apart keeps the localStorage of documents from other sites than the page.
	// Like browsers, it does not mix with that of the sites themselves.
	apart map[string]*LocalStorage
	// documents counts the documents so far.
	documents int
}

func (t *tree) add(p *Page) int {
	t.last++
	t.windows[t.last] = p
	return t.last
}

// Frame returns the document inside the first iframe that matches the CSS
// selector, as a Page with the same methods. It waits up to 15s for the iframe
// and its document. Browser.LoadFrames must be set.
//
// The document can come from any site that allows it. If its server or the page
// forbids it, for example with X-Frame-Options or a Content-Security-Policy, the
// error says so.
//
// The result belongs to the page: it stays usable when the iframe goes to another
// document, and ends with the iframe or the document around it. Waiting in
// one of them drives them all. Close does nothing and Goto is not possible.
func (p *Page) Frame(selector string) (*Page, error) {
	name, err := json.Marshal(selector)
	if err != nil {
		return nil, err
	}
	var (
		found    *Page
		obstacle string
	)
	done := false
	if !p.framing {
		err = errors.New("Browser.LoadFrames is not set")
	} else {
		done, err = p.drive(20*time.Millisecond, actionWait, func() (bool, error) {
			answer, err := p.eval(fmt.Sprintf("__browser.frames.find(%s)", name))
			if err != nil {
				return false, err
			}
			id, err := strconv.Atoi(answer)
			if err != nil {
				obstacle = answer
				return false, nil
			}
			found = p.doc.frames[id]
			switch {
			case found == nil || !found.frame.settled && found.doc == nil || found.moving():
				obstacle = "the iframe has not loaded"
				return false, nil
			case found.frame.failed != nil:
				return false, found.frame.failed
			case found.doc == nil:
				obstacle = "the iframe is empty"
				return false, nil
			}
			return found.doc.ready, nil
		})
	}
	if err == nil && !done {
		err = fmt.Errorf("%s after %s", obstacle, actionWait)
	}
	if err != nil {
		return nil, fmt.Errorf("damnbrowser: frame %s: %w", selector, err)
	}
	return found, nil
}

// root returns the page that the user opened.
func (p *Page) root() *Page {
	for p.frame != nil {
		p = p.frame.parent.page
	}
	return p
}

// family returns the page and all frames in it, inner ones first.
func (p *Page) family() []*Page {
	var out []*Page
	if p.doc != nil {
		for _, id := range slices.Sorted(maps.Keys(p.doc.frames)) {
			out = append(out, p.doc.frames[id].family()...)
		}
	}
	return append(out, p)
}

// moving reports whether the page is on its way to another document.
func (p *Page) moving() bool { return p.next != nil || p.frame != nil && p.frame.loading != nil }

// ancestors returns the documents around a frame, inner ones first.
func (p *Page) ancestors() []*document {
	var out []*document
	for p.frame != nil {
		out = append(out, p.frame.parent)
		p = p.frame.parent.page
	}
	return out
}

// above returns the URLs of the documents around a frame, for the decision about
// cookies. A document with an origin of its own belongs to no site.
func (p *Page) above() []*url.URL {
	var out []*url.URL
	for _, a := range p.ancestors() {
		if a.opaque {
			out = append(out, &url.URL{})
		} else {
			out = append(out, a.site)
		}
	}
	return out
}

// foreign reports whether the document is in a page of another site.
func (d *document) foreign() bool {
	return d.opaque || !sender{above: d.page.above()}.firstParty(d.site)
}

// storage returns the localStorage of the document.
func (d *document) storage() *LocalStorage {
	if !d.foreign() {
		return d.page.local
	}
	if d.opaque {
		return NewLocalStorage()
	}
	key := storageKey(d.page.root().doc.site)
	t := d.page.tree
	if t.apart[key] == nil {
		t.apart[key] = NewLocalStorage()
	}
	return t.apart[key]
}

// sessionKey returns the key of the document's sessionStorage in Page.session.
func (d *document) sessionKey() string {
	switch {
	case d.opaque:
		return ""
	case d.foreign():
		return storageKey(d.page.root().doc.site) + " " + storageKey(d.site)
	}
	return storageKey(d.site)
}

// frameInfo is what a document learns about its place. FrameInfo in
// js/src/frames.ts describes the fields.
type frameInfo struct {
	ID        int    `json:"id"`
	Parent    int    `json:"parent,omitempty"`
	Top       int    `json:"top"`
	Name      string `json:"name"`
	Base      string `json:"base,omitempty"`
	Origin    string `json:"origin"`
	Opaque    bool   `json:"opaque"`
	Scripting bool   `json:"scripting"`
	Forms     bool   `json:"forms"`
}

func (d *document) info() *frameInfo {
	p := d.page
	if !p.framing {
		return nil
	}
	i := &frameInfo{ID: p.id, Top: p.root().id, Origin: d.origin(), Opaque: d.opaque, Scripting: !d.denied.scripts, Forms: !d.denied.forms, Base: d.fallback}
	if p.frame != nil {
		i.Parent, i.Name = p.frame.parent.page.id, p.frame.name
	}
	return i
}

// frameRequest is what js/src/frames.ts passes for an iframe element.
type frameRequest struct {
	Name    string  `json:"name"`
	Sandbox *string `json:"sandbox"`
	// URL is absolute, or empty for an empty frame.
	URL    string  `json:"url"`
	From   string  `json:"from"`
	Srcdoc *string `json:"srcdoc"`
	// Base is the base URL of the document around it.
	Base string `json:"base"`
}

// frameCall does what js/src/frames.ts asks for. FrameHost there describes the
// operations.
func (d *document) frameCall(args []spidermonkey.Value) (spidermonkey.Value, error) {
	tree := d.page.tree
	text := func(i int) string { return args[i].String() }
	id := int(args[1].Float())
	switch text(0) {
	case "show":
		var r frameRequest
		if err := json.Unmarshal([]byte(text(2)), &r); err != nil {
			return nil, err
		}
		child := d.frames[id]
		if child == nil {
			if len(tree.windows) > maxFrames {
				d.page.log.Warn("iframe not loaded: the page has too many", "limit", maxFrames)
				return spidermonkey.ValueOf(0), nil
			}
			child = d.addFrame()
		}
		child.show(r)
		return spidermonkey.ValueOf(child.id), nil
	case "remove":
		if child := d.frames[id]; child != nil {
			child.discard()
			delete(d.frames, id)
		}
	case "post":
		if target := tree.windows[id]; target != nil {
			d.post(target, text(2), text(3))
		}
	case "parent":
		if p := tree.windows[id]; p != nil {
			if p.frame != nil {
				p = p.frame.parent.page
			}
			return spidermonkey.ValueOf(p.id), nil
		}
		return spidermonkey.ValueOf(0), nil
	case "closed":
		return spidermonkey.ValueOf(tree.windows[id] == nil), nil
	}
	return spidermonkey.Undefined(), nil
}

func (d *document) addFrame() *Page {
	p := d.page
	child := &Page{
		ctx: p.ctx, log: p.log, agent: p.agent, client: p.client, cookies: p.cookies, local: p.local, session: p.session,
		framing: true, tree: p.tree, left: maxNavigations, frame: &frame{parent: d},
	}
	child.id = p.tree.add(child)
	if d.frames == nil {
		d.frames = map[int]*Page{}
	}
	d.frames[child.id] = child
	return child
}

// show notes what the iframe element wants to show.
func (p *Page) show(r frameRequest) {
	f := p.frame
	f.name = r.Name
	f.flags = sandbox{}
	if r.Sandbox != nil {
		f.flags = parseSandbox(strings.Fields(*r.Sandbox))
	}
	switch {
	case r.Srcdoc != nil:
		f.srcdoc, f.base = *r.Srcdoc, r.Base
		p.next = &navigation{URL: srcdocURL, From: r.From, by: f.parent, page: f.parent.site, Replace: p.doc == nil}
	case r.URL != "":
		p.next = &navigation{URL: r.URL, From: r.From, by: f.parent, page: f.parent.location(r.From), Replace: p.doc == nil}
	default:
		p.empty(nil)
	}
}

const srcdocURL = "about:srcdoc"

// discard ends a frame for good.
func (p *Page) discard() {
	p.frame.gone = true
	p.empty(nil)
	delete(p.tree.windows, p.id)
}

// empty leaves the frame without a document, because of err unless it is nil.
func (p *Page) empty(err error) {
	f := p.frame
	p.next = nil
	p.stopLoading()
	if p.doc != nil {
		if !f.gone && len(p.visits) > 0 {
			p.leave()
		}
		p.doc.close()
		p.doc = nil
	}
	p.next = nil
	f.failed, f.announce = err, true
}

func (p *Page) stopLoading() {
	if l := p.frame.loading; l != nil {
		l.cancel()
		p.frame.loading = nil
	}
}

// loading is a request for the document of a frame.
type loading struct {
	*trip
	cancel context.CancelFunc
	done   chan struct{}
	body   []byte
	res    *http.Response
	err    error
}

// advance brings a frame one step further without waiting for anything.
func (p *Page) advance() error {
	f := p.frame
	if f.gone {
		return nil
	}
	if nav := p.next; nav != nil {
		p.next = nil
		p.stopLoading()
		if p.left == 0 {
			p.log.Warn("iframe not changed: it goes from one document to the next without end", "to", address(nav.URL))
		} else {
			p.left--
			if err := p.begin(*nav); err != nil {
				return p.fail(nav.URL, err)
			}
		}
	}
	if l := f.loading; l != nil {
		select {
		case <-l.done:
			f.loading = nil
			defer l.cancel()
			if l.err != nil {
				return p.fail(l.nav.URL, l.err)
			}
			ok, err := p.install(l.trip, l.body, l.res)
			if err == nil && !ok && p.doc == nil {
				err = errors.New("the response is not a document")
			}
			if err != nil {
				return p.fail(l.nav.URL, err)
			}
		default:
		}
	}
	if p.doc != nil && p.next == nil {
		if err := p.doc.resume(); err != nil {
			return p.fail(p.doc.url.String(), err)
		}
	}
	if f.announce {
		f.announce, f.settled = false, true
		if _, err := f.parent.eval(fmt.Sprintf("__browser.frames.loaded(%d)", p.id)); err != nil {
			return p.ctx.Err()
		}
	}
	return nil
}

// fail leaves the frame empty, and lets the page around it go on unless that has
// ended too.
func (p *Page) fail(url string, err error) error {
	if p.ctx.Err() != nil {
		return err
	}
	// The error of the client names the whole URL, which can hold secrets.
	if e := (*urlError)(nil); errors.As(err, &e) {
		err = e.Err
	}
	err = fmt.Errorf("%s was not loaded: %w", address(url), err)
	p.log.Warn("iframe is empty", "error", err)
	p.empty(err)
	return nil
}

type urlError = url.Error

// begin starts to load a document.
func (p *Page) begin(nav navigation) error {
	t, err := p.plan(nav)
	if err != nil || t == nil {
		return err
	}
	if ok, err := p.mayLeave(); err != nil || !ok {
		return err
	}
	if t.nav.URL == srcdocURL {
		_, err := p.install(t, []byte(p.frame.srcdoc), nil)
		return err
	}
	ctx, cancel := context.WithCancel(p.ctx)
	l := &loading{trip: t, cancel: cancel, done: make(chan struct{})}
	p.frame.loading = l
	go func() {
		defer close(l.done)
		l.body, l.res, l.err = p.read(ctx, t.sender, t.req)
	}()
	return nil
}

// admit returns a function that decides whether a frame may request a URL. It
// runs outside the goroutine of the page, so it must not look at the documents.
func (p *Page) admit() func(u *url.URL, redirected bool) error {
	parent := p.frame.parent
	policies, self := parent.policies, parent.site
	var urls []url.URL
	secure := false
	for _, a := range p.ancestors() {
		urls = append(urls, *a.url)
		secure = secure || a.site.Scheme == "https"
	}
	return func(u *url.URL, redirected bool) error {
		for _, policy := range policies {
			if !policy.allowsFrame(u, self, redirected) {
				return errors.New("the Content-Security-Policy of the page does not allow it")
			}
		}
		if secure && !isSecure(u) {
			return errors.New("the page is encrypted and it is not")
		}
		// Like Chrome, a page may contain itself once.
		same := 0
		for _, a := range urls {
			a.Fragment, a.RawFragment = u.Fragment, u.RawFragment
			if a == *u {
				same++
			}
		}
		if same > 1 {
			return errors.New("it contains itself")
		}
		return nil
	}
}

// post sends a message to another document. It arrives in a task of its own,
// if the document there still is from the wanted origin then.
func (d *document) post(target *Page, message, want string) {
	from, origin := d.page.id, d.origin()
	to := target.doc
	if to == nil {
		d.page.log.Warn("message lost: the iframe is empty or has not loaded", "from", origin)
		return
	}
	if want != "*" {
		u, err := url.Parse(want)
		if err != nil || to.opaque || storageKey(u) != storageKey(to.site) {
			d.page.log.Warn("message lost: the recipient is from another origin", "from", origin, "wanted", want, "actual", to.origin())
			return
		}
	}
	args, err := json.Marshal([]any{message, origin, from})
	if err != nil {
		return
	}
	if to.messages+len(args) > maxMessages {
		d.page.log.Warn("message lost: too many wait for the recipient", "from", origin)
		return
	}
	to.messages += len(args)
	to.web.Loop().Post(func() error {
		to.messages -= len(args)
		_, err := to.eval(fmt.Sprintf("__browser.frames.receive(...%s)", args))
		return err
	})
}

// origin returns the origin as scripts see it.
func (d *document) origin() string {
	if d.opaque {
		return "null"
	}
	return storageKey(d.site)
}

// destination returns the page that a navigation is for, or nil if that would
// be a new window.
func (d *document) destination(nav navigation) *Page {
	p := d.page
	switch strings.ToLower(nav.Target) {
	case "", "_self":
		if nav.Window != 0 {
			return p.tree.windows[nav.Window]
		}
		return p
	case "_parent":
		if p.frame != nil {
			return p.frame.parent.page
		}
		return p
	case "_top":
		return p.root()
	}
	for _, group := range [][]*Page{p.family(), p.root().family()} {
		for _, q := range group {
			if q.frame != nil && q.frame.name == nav.Target {
				return q
			}
		}
	}
	return nil
}

// mayNavigate reports whether the document may send another page somewhere.
func (d *document) mayNavigate(p *Page) bool {
	for _, a := range p.ancestors() {
		if a == d {
			return true
		}
	}
	if p.frame == nil {
		active := time.Since(d.page.frame.acted) < activation
		if d.denied.top && (d.denied.userTop || !active) {
			return false
		}
		return active || d.allowed(p.doc)
	}
	return !d.denied.others && slices.ContainsFunc(append(p.ancestors(), p.doc), d.allowed)
}

// allowed reports whether the documents have the same origin.
func (d *document) allowed(other *document) bool {
	return other != nil && !d.opaque && !other.opaque && sameOrigin(d.site, other.site)
}

// turn runs what is due in the document, without waiting.
func (d *document) turn() error {
	if err := d.complete(); err != nil {
		return err
	}
	if len(d.frames) > 0 && time.Since(d.swept) > 10*time.Millisecond {
		d.swept = time.Now()
		if _, err := d.eval("__browser.frames.sweep()"); err != nil {
			return err
		}
	}
	over := false
	d.web.Loop().Post(func() error { over = true; return nil })
	return d.web.Loop().RunUntil(d.ctx, func() bool { return over || d.page.next != nil })
}

// round gives the page and each of its frames a turn.
func (p *Page) round() error {
	for _, q := range p.family() {
		if q.frame != nil {
			if err := q.advance(); err != nil {
				return err
			}
		}
		d := q.doc
		if d == nil || q.next != nil {
			continue
		}
		err := d.turn()
		switch {
		case err == nil:
		case p.ctx.Err() != nil:
			return err
		case !errors.Is(err, spidermonkey.ErrTerminated):
			// An exception in a page callback stops the loop but not the page.
			p.log.Warn("page callback failed", "error", err)
		case q.frame == nil:
			return err
		default:
			if err := q.fail(d.url.String(), err); err != nil {
				return err
			}
		}
	}
	return nil
}
