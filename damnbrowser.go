// Package damnbrowser loads web pages inside the Go process, without cgo or an
// external browser: it fetches a URL, builds a DOM for it and runs its scripts.
// The JavaScript engine is go-spidermonkey.
//
// The DOM is linkedom, with the browser APIs that client-side frameworks expect
// added on top. There is no layout, so pages that only show content after
// measuring elements may come out incomplete. A module that calls import()
// while it is still being evaluated cannot load a module that imports it back;
// the engine rejects that.
package damnbrowser

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	spidermonkey "github.com/goccy/go-spidermonkey"
	"github.com/goccy/go-spidermonkey/compat/web"
)

//go:embed js/page.bundle.js
var pageJS string

const defaultUserAgent = "Mozilla/5.0 (compatible; damnbrowser)"

// maxBody limits the size of a page or script in bytes.
var maxBody int64 = 64 << 20

// maxModules limits the total size of the module sources a page keeps in bytes.
var maxModules = 256 << 20

// Browser holds the settings for the pages it opens. Each page gets an
// interpreter of its own. The zero value is ready to use and safe for
// concurrent use.
type Browser struct {
	// AllowPrivateNetwork lets pages reach loopback, link-local and private
	// addresses. Leave it off for pages you do not control.
	AllowPrivateNetwork bool
	// Transport sends the requests of pages in place of the network, for example
	// to the handler of a test: httptest.NewTestServer(t, handler).Client().Transport.
	// It decides what pages can reach, so AllowPrivateNetwork has no effect. Cookies
	// and redirects are not its concern.
	Transport http.RoundTripper
	// UserAgent is sent with requests and reported by navigator.userAgent.
	UserAgent string
	// Logger receives console output and script errors. Nil discards them.
	Logger *slog.Logger
	// Jar keeps the cookies of all pages. If it is nil, each page starts without
	// cookies and has its own.
	Jar *CookieJar
	// LocalStorage keeps the localStorage of all pages. If it is nil, each page
	// starts with none and has its own.
	LocalStorage *LocalStorage
	// LoadFrames loads the documents in iframes and runs their scripts. Use
	// Page.Frame to work with them. Each has an interpreter of its own, so pages
	// with many iframes take longer and need more memory.
	LoadFrames bool
	// Layout tells pages how large their elements are and what style sheets do to
	// them. If it is nil, all elements measure zero.
	Layout Layout
	// Dialogs answers the dialogs of pages until Page.HandleDialogs replaces it. If
	// it is nil, dialogs are dismissed, but pages with unsaved changes can be left.
	// Pages wait for the answer, so the function must not use them.
	Dialogs func(Dialog) Answer
}

type script struct {
	Index  int
	Module bool
	Src    string
	Code   string
	Late   bool
}

// Render opens url, waits for it with the default WaitIdle limits and returns
// the resulting HTML. It does so for error pages too; use Open and
// Page.StatusCode to tell them apart.
func (b *Browser) Render(ctx context.Context, url string) (string, error) {
	p, err := b.Open(ctx, url)
	if err != nil {
		return "", err
	}
	defer p.Close()
	if err := p.WaitIdle(0, 0); err != nil {
		return "", err
	}
	return p.HTML()
}

// Open loads url and runs the scripts in its HTML. Timers and requests that
// they start make progress only during WaitIdle and WaitFor. Canceling ctx stops the page,
// also after Open returns. The caller must Close the page.
func (b *Browser) Open(ctx context.Context, url string) (*Page, error) {
	p, err := b.open(ctx, url)
	if err != nil {
		return nil, fmt.Errorf("damnbrowser: open %s: %w", url, err)
	}
	return p, nil
}

func (b *Browser) open(ctx context.Context, pageURL string) (*Page, error) {
	p := &Page{ctx: ctx, log: b.Logger, agent: b.UserAgent, session: map[string]json.RawMessage{}, cookies: b.Jar, local: b.LocalStorage, layout: b.Layout, dialogs: b.Dialogs}
	p.framing, p.tree, p.left = b.LoadFrames, &tree{windows: map[int]*Page{}, apart: map[string]*LocalStorage{}}, maxNavigations
	p.id = p.tree.add(p)
	if p.local == nil {
		p.local = NewLocalStorage()
	}
	if p.cookies == nil {
		p.cookies = NewCookieJar()
	}
	if p.log == nil {
		p.log = slog.New(slog.DiscardHandler)
	}
	if p.agent == "" {
		p.agent = defaultUserAgent
	}
	p.client = b.client(p.cookies)
	if err := p.visitURL(pageURL); err != nil {
		p.Close()
		return nil, err
	}
	return p, nil
}

// client returns the client for all requests of a page.
func (b *Browser) client(jar *CookieJar) *http.Client {
	if b.Transport != nil {
		return &http.Client{Transport: &transport{base: b.Transport, cookies: jar}, CheckRedirect: follow}
	}
	dialer := &net.Dialer{Control: func(_, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}
		if !b.AllowPrivateNetwork && !isPublic(host) {
			return fmt.Errorf("connection to non-public address %s is not allowed", host)
		}
		return nil
	}}
	own := &http.Transport{DialContext: dialer.DialContext, ForceAttemptHTTP2: true}
	return &http.Client{Transport: &transport{base: own, cookies: jar, own: own}, CheckRedirect: follow}
}

func orDefault(d, def time.Duration) time.Duration {
	if d == 0 {
		return def
	}
	return d
}

// isPublic reports whether ip is a globally routable unicast address.
func isPublic(ip string) bool {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	addr = addr.Unmap().WithZone("")
	if !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	if addr.Is6() && !globalIPv6.Contains(addr) {
		return false
	}
	for _, p := range nonPublic {
		if p.Contains(addr) {
			return false
		}
	}
	return true
}

// globalIPv6 is the only IPv6 range in which global addresses are assigned.
var globalIPv6 = netip.MustParsePrefix("2000::/3")

var nonPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // carrier-grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), // benchmarking
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("168.63.129.16/32"), // the platform service of Azure
	netip.MustParsePrefix("2001::/23"),        // special purposes; Teredo can embed a private IPv4 address
	netip.MustParsePrefix("2001:db8::/32"),    // documentation
	netip.MustParsePrefix("2002::/16"),        // 6to4, like Teredo
	netip.MustParsePrefix("3fff::/20"),        // documentation
}

// Page is a loaded page, like a tab of a browser: it keeps its cookies, storage
// and history when it goes to another document. It is not safe for concurrent
// use.
type Page struct {
	ctx     context.Context
	log     *slog.Logger
	agent   string
	client  *http.Client
	cookies *CookieJar
	local   *LocalStorage
	layout  Layout
	// dialogs is only set for the outermost page.
	dialogs func(Dialog) Answer
	// session holds sessionStorage by origin.
	session map[string]json.RawMessage
	visits  []*visit
	// current is the index of the visit that doc belongs to.
	current int
	// doc is nil if the page is an empty iframe.
	doc *document
	// next is where the page has to go.
	next *navigation
	// id is the number of the page in tree.windows.
	id      int
	tree    *tree
	framing bool
	// frame is nil if the page is not in an iframe.
	frame *frame
	// left is how often an iframe may still go to another document during a call.
	left int
}

// document is one document of a page, with an interpreter of its own.
type document struct {
	page   *Page
	ctx    context.Context
	cancel context.CancelFunc
	url    *url.URL
	// site is the URL that decides about the origin and the site. It differs from
	// url if the HTML comes from an iframe element.
	site *url.URL
	// opaque is set if the document has an origin of its own instead.
	opaque bool
	// fallback is the base URL if url cannot be one.
	fallback string
	status   int
	header   http.Header
	policies []policy
	denied   sandbox
	// number tells the documents of a page and its frames apart.
	number int
	frames map[int]*Page
	// swept is when the page was last asked for removed iframes.
	swept time.Time
	// messages is the size of the messages that wait for the document.
	messages int
	// scripts are those that have not run yet.
	scripts []script
	// ready is set when the document is there, and completed when its iframes are too.
	ready, completed bool
	// base is the URL that import() in classic scripts is resolved against.
	base    string
	modules map[string]string
	// moduleBytes is the size of modules.
	moduleBytes int
	exchanges   map[string]*exchange
	// acted is set once the user has done something in the document.
	acted bool
	// arrangement is the layout that scripts saw last.
	arrangement Arrangement
	js          *spidermonkey.JS
	web         *web.Web
}

// Close releases the interpreter and the page's connections.
func (p *Page) Close() {
	if p.frame != nil {
		return
	}
	if p.doc != nil {
		p.doc.close()
	}
	p.client.CloseIdleConnections()
}

func (d *document) close() {
	for _, child := range d.frames {
		child.discard()
	}
	d.frames = nil
	d.cancel()
	d.dropArrangement()
	if d.web != nil {
		d.web.Close()
	}
	if d.js != nil {
		d.js.Close()
	}
}

// StatusCode returns the HTTP status of the current document. Open succeeds whatever the
// status is, as in a browser.
func (p *Page) StatusCode() int {
	if p.doc == nil {
		return 0
	}
	return p.doc.status
}

// Header returns the header of the HTTP response that the document came with, after
// redirects.
func (p *Page) Header() http.Header {
	if p.doc == nil {
		return nil
	}
	return p.doc.header
}

// eval runs src in the current document.
func (p *Page) eval(src string) (string, error) {
	if p.doc == nil {
		return "", p.absent()
	}
	return p.doc.eval(src)
}

// absent says why a page has no document.
func (p *Page) absent() error {
	switch f := p.frame; {
	case f.gone:
		return errors.New("the iframe no longer exists")
	case f.failed != nil:
		return f.failed
	}
	return errors.New("the iframe is empty")
}

// HTML returns the current document serialized as HTML.
func (p *Page) HTML() (string, error) { return p.eval("__browser.html()") }

// Snapshot returns the current document as HTML that looks the same without its scripts,
// for example to render or save it. Unlike HTML, it includes CSS rules that scripts
// inserted, what is entered and selected in forms, and shadow trees. Scripts are left
// empty, and passwords are replaced by dots. A base element makes relative URLs resolve
// as in the page.
//
// The HTML is not safe to show in a browser if you do not trust the page: event handler
// attributes, javascript: URLs and the srcdoc of iframes are still there. Fetch loads the
// files that it refers to.
func (p *Page) Snapshot() (string, error) { return p.eval("__browser.snapshot()") }

// Eval runs src in the page and returns its value converted to a string.
func (p *Page) Eval(src string) (string, error) { return p.eval(src) }

// script loads the source of a script. The page can get at it, so it is only
// loaded with cookies from the page's own origin.
func (d *document) script(u string) (string, error) {
	body, res, err := d.page.get(d.sender(matching, d.site), u)
	if err != nil {
		return "", err
	}
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("get %s: %s", u, res.Status)
	}
	return string(body), nil
}

func (d *document) eval(src string) (string, error) {
	res, err := d.js.Eval(d.ctx, src)
	if err != nil {
		return "", err
	}
	if res.Error != nil {
		return "", res.Error
	}
	return res.Value.String(), nil
}

// emptySegment stands for an empty path segment of a URL in a module name. It
// is not a valid escape, so URLs do not contain it.
const emptySegment = "%-"

// moduleName returns the name of the module at u. The engine resolves relative
// imports as file paths, which drops the empty segments that URLs can have, so
// they are filled. js/src/module-name.ts does the same for inserted scripts.
func moduleName(u string) string {
	scheme, rest, ok := strings.Cut(u, "://")
	if !ok {
		return u
	}
	segments := strings.Split(rest, "/")
	for i, s := range segments {
		if s == "" {
			segments[i] = emptySegment
		}
	}
	return scheme + ":/" + strings.Join(segments, "/")
}

func moduleURL(name string) string {
	scheme, rest, ok := strings.Cut(name, ":/")
	if !ok {
		return name
	}
	return scheme + "://" + strings.ReplaceAll(strings.TrimPrefix(rest, "/"), "/"+emptySegment, "/")
}

// hasDefault matches the source of modules that export a default.
var hasDefault = regexp.MustCompile(`\bexport\s*default\b|\bas\s+default\b|\bexport\s*\{[^}]*\bdefault\b`)

// loadModule returns the source for a module specifier. The engine has already
// resolved specifiers like ./a.js in modules to the name of the module. Others,
// like /a.js or https://example.com/a.js, arrive as written; they get a module
// that forwards to the one with the proper name, so that each URL is
// instantiated once.
func (d *document) loadModule(specifier, referrer string) (string, error) {
	u := moduleURL(specifier)
	if moduleName(u) == specifier && strings.Contains(specifier, ":/") {
		return d.moduleSource(u)
	}
	base := d.base
	if referrer != "" {
		base = moduleURL(referrer)
		if !strings.Contains(specifier, "/") {
			return "", fmt.Errorf("module specifier %q is neither a URL nor a path", specifier)
		}
	}
	from, err := url.Parse(base)
	if err != nil {
		return "", err
	}
	to, err := from.Parse(specifier)
	if err != nil {
		return "", err
	}
	source, err := d.moduleSource(to.String())
	if err != nil {
		return "", err
	}
	name, err := json.Marshal(moduleName(to.String()))
	if err != nil {
		return "", err
	}
	forward := fmt.Sprintf("export * from %s;", name)
	if hasDefault.MatchString(source) {
		forward += fmt.Sprintf("export { default } from %s;", name)
	}
	return forward, nil
}

// moduleSource fetches the source of a module once.
func (d *document) moduleSource(u string) (string, error) {
	if source, ok := d.modules[u]; ok {
		return source, nil
	}
	source, err := d.script(u)
	if err != nil {
		return "", err
	}
	if d.modules == nil {
		d.modules = map[string]string{}
	}
	if d.moduleBytes += len(u) + len(source); d.moduleBytes > maxModules {
		return "", fmt.Errorf("get %s: the modules of the page exceed %d bytes", u, maxModules)
	}
	d.modules[u] = source
	return source, nil
}

// boot builds the document. Its scripts run in resume.
func (d *document) boot(source string, carried []byte) error {
	global := d.js.Global()
	undefined := spidermonkey.Undefined()
	origin, local, foreign := storageKey(d.site), d.storage(), d.foreign()
	for name, fn := range map[string]func(args []spidermonkey.Value) (spidermonkey.Value, error){
		"script": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			code, err := d.script(args[0].String())
			return spidermonkey.ValueOf(code), err
		},
		"evaluate": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			res, err := d.js.Eval(d.ctx, args[0].String())
			if err != nil {
				return nil, err
			}
			if res.Error != nil {
				return nil, res.Error
			}
			if o := res.Value.Object(); o != nil {
				return undefined, o.Free()
			}
			return undefined, nil
		},
		"parse": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			source, err := normalize(d.ctx, args[0].String(), false)
			return spidermonkey.ValueOf(source), err
		},
		"navigate": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			ok, err := d.navigate(args[0].String())
			return spidermonkey.ValueOf(ok), err
		},
		"dialog": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			return d.dialogCall(args)
		},
		"layout": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			return d.layoutCall(args)
		},
		"frame": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			return d.frameCall(args)
		},
		"cookies": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			if d.opaque {
				return spidermonkey.ValueOf(""), nil
			}
			return spidermonkey.ValueOf(d.page.cookies.forScript(d.location(args[0].String()), foreign)), nil
		},
		"setCookie": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			if !d.opaque {
				d.page.cookies.storeFromScript(d.location(args[1].String()), args[0].String(), foreign)
			}
			return undefined, nil
		},
		"local": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			return local.call(origin, args)
		},
		"send": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			return undefined, d.send(args)
		},
		"receive": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			d.receive(args[0].String(), args[1].Object())
			return undefined, nil
		},
		"end": func(args []spidermonkey.Value) (spidermonkey.Value, error) {
			d.end(args[0].String())
			return undefined, nil
		},
	} {
		if err := global.DefineFunc("__browser_"+name, func(_ spidermonkey.Config, args []spidermonkey.Value) (spidermonkey.Value, error) {
			return fn(args)
		}); err != nil {
			return err
		}
	}
	d.js.SetModuleLoader(func(_ spidermonkey.Config, specifier, referrer string) (string, error) {
		return d.loadModule(specifier, referrer)
	})
	if _, err := d.eval(pageJS + "\n;0"); err != nil {
		return fmt.Errorf("load page environment: %w", err)
	}
	args, err := json.Marshal([]string{source, href(d.url), d.page.agent})
	if err != nil {
		return err
	}
	list, err := d.eval(fmt.Sprintf("__browser_boot(...%s, %s)", args, carried))
	if err != nil {
		return fmt.Errorf("build document: %w", err)
	}
	var scripts []script
	if err := json.Unmarshal([]byte(list), &scripts); err != nil {
		return err
	}
	if d.denied.scripts {
		scripts = nil
	}
	// Parser-blocking scripts run first, then deferred ones and modules.
	for _, late := range []bool{false, true} {
		for _, s := range scripts {
			if (s.Late || s.Module) == late {
				d.scripts = append(d.scripts, s)
			}
		}
	}
	d.base, err = d.eval("document.baseURI")
	return err
}

// resume runs the scripts that have not run yet, up to one that leaves the
// document.
func (d *document) resume() error {
	for len(d.scripts) > 0 {
		s := d.scripts[0]
		d.scripts = d.scripts[1:]
		if err := d.run(s); err != nil {
			if d.ctx.Err() != nil || errors.Is(err, spidermonkey.ErrTerminated) {
				return err
			}
			d.page.log.Warn("page script failed", "src", s.Src, "error", err)
		}
		if d.page.next != nil {
			// The user never saw this document, so it is not worth going back to.
			d.page.next.Replace = true
			return nil
		}
	}
	if d.ready {
		return nil
	}
	d.ready = true
	if _, err := d.eval(`__browser.ready("interactive")`); err != nil {
		return err
	}
	return d.complete()
}

// complete fires the load event once the iframes have loaded.
func (d *document) complete() error {
	if !d.ready || d.completed {
		return nil
	}
	for _, child := range d.frames {
		if !child.frame.settled {
			return nil
		}
	}
	d.completed = true
	if f := d.page.frame; f != nil {
		f.announce = true
	}
	_, err := d.eval(`__browser.ready("complete")`)
	return err
}

func (d *document) run(s script) error {
	name := s.Src
	if name == "" {
		name = fmt.Sprintf("%s#inline-%d", d.url, s.Index)
	} else {
		code, err := d.script(s.Src)
		if err != nil {
			return err
		}
		s.Code = code
	}
	if s.Module {
		res, err := d.js.EvalModule(d.ctx, moduleName(name), s.Code)
		if err != nil {
			return err
		}
		return res.Error
	}
	args, err := json.Marshal([]string{s.Code, name})
	if err != nil {
		return err
	}
	_, err = d.eval(fmt.Sprintf("__browser.runScript(%d, ...%s)", s.Index, args))
	return err
}

// WaitIdle drives timers and requests until the DOM has stayed unchanged, with
// no request in flight, for quiet. After maxWait it returns nil even if the
// page is still busy. Zero means 500ms for quiet and 15s for maxWait.
//
// WaitIdle and WaitFor also load the document that a page goes to, for example
// after a click on a link. If that fails they return the error, and the page
// stays where it was.
func (p *Page) WaitIdle(quiet, maxWait time.Duration) error {
	quiet = orDefault(quiet, 500*time.Millisecond)
	var last []string
	changed := time.Now()
	_, err := p.drive(100*time.Millisecond, maxWait, func() (bool, error) {
		var now []string
		busy := false
		for _, q := range p.root().family() {
			if q.frame != nil && (q.moving() || !q.frame.settled) {
				busy = true
			}
			if q.doc == nil {
				continue
			}
			state, err := q.eval("__browser.pending() + ':' + __browser.html()")
			if err != nil {
				return false, err
			}
			busy = busy || !strings.HasPrefix(state, "0:")
			now = append(now, strconv.Itoa(q.doc.number), state)
		}
		if !slices.Equal(now, last) {
			last, changed = now, time.Now()
		}
		return !busy && time.Since(changed) >= quiet, nil
	})
	return err
}

// WaitFor drives timers and requests until the JavaScript expression expr is
// truthy, and reports whether that happened within maxWait. Zero means 15s.
func (p *Page) WaitFor(expr string, maxWait time.Duration) (bool, error) {
	return p.drive(10*time.Millisecond, maxWait, func() (bool, error) {
		v, err := p.eval("!!(" + expr + "\n)")
		return v == "true", err
	})
}

// drive runs the event loop until done, asked every poll, returns true.
func (p *Page) drive(poll, maxWait time.Duration, done func() (bool, error)) (bool, error) {
	maxWait = orDefault(maxWait, 15*time.Second)
	asked := p
	p = p.root()
	if asked != p && asked.frame.gone {
		return false, asked.absent()
	}
	for _, q := range p.family() {
		q.left = maxNavigations
	}
	var (
		start    = time.Now()
		left     = maxNavigations
		checked  time.Time
		finished bool
		doneErr  error
	)
	stop := func() bool {
		if p.next != nil {
			return true
		}
		if time.Since(checked) < poll {
			return false
		}
		checked = time.Now()
		// An iframe that is on its way to another document is not asked before it is there.
		if !(asked.frame != nil && asked.moving()) {
			finished, doneErr = done()
		}
		return finished || doneErr != nil || time.Since(start) >= maxWait
	}
	for {
		if err := p.settle(&left); err != nil {
			return false, err
		}
		if len(p.doc.frames) > 0 {
			if err := p.round(); err != nil {
				return false, err
			}
			if p.next == nil && stop() {
				return finished, doneErr
			}
			time.Sleep(time.Millisecond)
			continue
		}
		// The heartbeat keeps the loop turning while the page has nothing to do.
		if _, err := p.doc.eval("globalThis.__browser_heartbeat ??= setInterval(() => {}, 10); 0"); err != nil {
			return false, err
		}
		err := p.doc.web.Loop().RunUntil(p.ctx, func() bool { return len(p.doc.frames) > 0 || stop() })
		if doneErr != nil {
			return false, doneErr
		}
		if err == nil && !finished && len(p.doc.frames) > 0 {
			continue
		}
		if err == nil && (finished || p.next == nil) {
			return finished, nil
		}
		if err != nil {
			if p.ctx.Err() != nil || errors.Is(err, spidermonkey.ErrTerminated) {
				return false, err
			}
			// An exception in a page callback stops the loop but not the page.
			p.log.Warn("page callback failed", "error", err)
		}
		if time.Since(start) >= maxWait {
			return false, nil
		}
	}
}

type logWriter struct{ log *slog.Logger }

func (w *logWriter) Write(b []byte) (int, error) {
	w.log.Info("console", "text", strings.TrimRight(string(b), "\n"))
	return len(b), nil
}
