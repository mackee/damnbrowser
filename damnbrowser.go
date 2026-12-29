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
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"syscall"
	"time"

	spidermonkey "github.com/goccy/go-spidermonkey"
	"github.com/goccy/go-spidermonkey/compat/web"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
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
	// UserAgent is sent with requests and reported by navigator.userAgent.
	UserAgent string
	// Logger receives console output and script errors. Nil discards them.
	Logger *slog.Logger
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

func (b *Browser) open(ctx context.Context, pageURL string) (_ *Page, err error) {
	p := &Page{ctx: ctx, log: b.Logger, agent: b.UserAgent}
	defer func() {
		if err != nil {
			p.Close()
		}
	}()
	if p.log == nil {
		p.log = slog.New(slog.DiscardHandler)
	}
	if p.agent == "" {
		p.agent = defaultUserAgent
	}
	allowed := func(ip string) bool { return b.AllowPrivateNetwork || isPublic(ip) }
	dialer := &net.Dialer{Control: func(_, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}
		if !allowed(host) {
			return fmt.Errorf("connection to non-public address %s is not allowed", host)
		}
		return nil
	}}
	transport := &http.Transport{DialContext: dialer.DialContext, ForceAttemptHTTP2: true}
	p.client = &http.Client{Transport: transport}

	source, finalURL, err := p.document(pageURL)
	if err != nil {
		return nil, err
	}

	console := &logWriter{log: p.log}
	js, err := spidermonkey.New(spidermonkey.Config{
		MaxMemoryBytes: 1 << 30,
		Stdout:         console,
		Stderr:         console,
		Resolve:        func(string) bool { return true },
		Dial:           func(_, _, ip string, _ int) bool { return allowed(ip) },
	})
	if err != nil {
		return nil, err
	}
	p.js = js
	w, err := web.Install(js)
	if err != nil {
		return nil, err
	}
	p.web = w

	if err := p.boot(source, finalURL); err != nil {
		return nil, err
	}
	return p, nil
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

// Page is a loaded page. It is not safe for concurrent use.
type Page struct {
	ctx    context.Context
	log    *slog.Logger
	agent  string
	client *http.Client
	status int
	header http.Header
	// base is the URL that import() in classic scripts is resolved against.
	base    string
	modules map[string]string
	// moduleBytes is the size of modules.
	moduleBytes int
	js          *spidermonkey.JS
	web         *web.Web
}

// Close releases the interpreter and the page's connections.
func (p *Page) Close() {
	if p.web != nil {
		p.web.Close()
	}
	if p.js != nil {
		p.js.Close()
	}
	if p.client != nil {
		p.client.CloseIdleConnections()
	}
}

// StatusCode returns the HTTP status of the page. Open succeeds whatever the
// status is, as in a browser.
func (p *Page) StatusCode() int { return p.status }

// Header returns the header of the HTTP response that the page came with, after
// redirects.
func (p *Page) Header() http.Header { return p.header }

// HTML returns the current document serialized as HTML.
func (p *Page) HTML() (string, error) { return p.eval("__browser.html()") }

// Eval runs src in the page and returns its value converted to a string.
func (p *Page) Eval(src string) (string, error) { return p.eval(src) }

func (p *Page) get(u string) (body []byte, res *http.Response, err error) {
	req, err := http.NewRequestWithContext(p.ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("User-Agent", p.agent)
	res, err = p.client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer res.Body.Close()
	body, err = io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(body)) > maxBody {
		return nil, nil, fmt.Errorf("get %s: body exceeds %d bytes", u, maxBody)
	}
	return body, res, nil
}

// document fetches the page and normalizes it with an HTML5 parser, because
// linkedom does not supply the html, head and body tags a page leaves out.
func (p *Page) document(u string) (source, finalURL string, err error) {
	body, res, err := p.get(u)
	if err != nil {
		return "", "", err
	}
	p.status, p.header = res.StatusCode, res.Header
	enc, _, _ := charset.DetermineEncoding(body, res.Header.Get("Content-Type"))
	doc, err := html.Parse(enc.NewDecoder().Reader(bytes.NewReader(body)))
	if err != nil {
		return "", "", err
	}
	var b strings.Builder
	if err := html.Render(&b, doc); err != nil {
		return "", "", err
	}
	final := *res.Request.URL
	if final.Fragment == "" {
		if orig, err := url.Parse(u); err == nil {
			final.Fragment = orig.Fragment
		}
	}
	return b.String(), final.String(), nil
}

func (p *Page) script(u string) (string, error) {
	body, res, err := p.get(u)
	if err != nil {
		return "", err
	}
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("get %s: %s", u, res.Status)
	}
	return string(body), nil
}

func (p *Page) eval(src string) (string, error) {
	res, err := p.js.Eval(p.ctx, src)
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
func (p *Page) loadModule(specifier, referrer string) (string, error) {
	u := moduleURL(specifier)
	if moduleName(u) == specifier && strings.Contains(specifier, ":/") {
		return p.moduleSource(u)
	}
	base := p.base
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
	source, err := p.moduleSource(to.String())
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
func (p *Page) moduleSource(u string) (string, error) {
	if source, ok := p.modules[u]; ok {
		return source, nil
	}
	source, err := p.script(u)
	if err != nil {
		return "", err
	}
	if p.modules == nil {
		p.modules = map[string]string{}
	}
	if p.moduleBytes += len(u) + len(source); p.moduleBytes > maxModules {
		return "", fmt.Errorf("get %s: the modules of the page exceed %d bytes", u, maxModules)
	}
	p.modules[u] = source
	return source, nil
}

func (p *Page) boot(source, pageURL string) error {
	global := p.js.Global()
	if err := global.DefineFunc("__browser_fetch", func(_ spidermonkey.Config, args []spidermonkey.Value) (spidermonkey.Value, error) {
		code, err := p.script(args[0].String())
		return spidermonkey.ValueOf(code), err
	}); err != nil {
		return err
	}
	p.js.SetModuleLoader(func(_ spidermonkey.Config, specifier, referrer string) (string, error) {
		return p.loadModule(specifier, referrer)
	})
	if _, err := p.eval(pageJS + "\n;0"); err != nil {
		return fmt.Errorf("load page environment: %w", err)
	}
	args, err := json.Marshal([]string{source, pageURL, p.agent})
	if err != nil {
		return err
	}
	list, err := p.eval("__browser_boot(..." + string(args) + ")")
	if err != nil {
		return fmt.Errorf("build document: %w", err)
	}
	var scripts []script
	if err := json.Unmarshal([]byte(list), &scripts); err != nil {
		return err
	}
	if p.base, err = p.eval("document.baseURI"); err != nil {
		return err
	}
	// Parser-blocking scripts run first, then deferred ones and modules.
	for _, late := range []bool{false, true} {
		for _, s := range scripts {
			if (s.Late || s.Module) != late {
				continue
			}
			if err := p.run(s, pageURL); err != nil {
				if p.ctx.Err() != nil || errors.Is(err, spidermonkey.ErrTerminated) {
					return err
				}
				p.log.Warn("page script failed", "src", s.Src, "error", err)
			}
		}
	}
	_, err = p.eval("__browser.ready()")
	return err
}

func (p *Page) run(s script, pageURL string) error {
	name := s.Src
	if name == "" {
		name = fmt.Sprintf("%s#inline-%d", pageURL, s.Index)
	} else {
		code, err := p.script(s.Src)
		if err != nil {
			return err
		}
		s.Code = code
	}
	if s.Module {
		res, err := p.js.EvalModule(p.ctx, moduleName(name), s.Code)
		if err != nil {
			return err
		}
		return res.Error
	}
	args, err := json.Marshal([]string{s.Code, name})
	if err != nil {
		return err
	}
	_, err = p.eval(fmt.Sprintf("__browser.runScript(%d, ...%s)", s.Index, args))
	return err
}

// WaitIdle drives timers and requests until the DOM has stayed unchanged, with
// no request in flight, for quiet. After maxWait it returns nil even if the
// page is still busy. Zero means 500ms for quiet and 15s for maxWait.
func (p *Page) WaitIdle(quiet, maxWait time.Duration) error {
	quiet = orDefault(quiet, 500*time.Millisecond)
	var last string
	changed := time.Now()
	_, err := p.drive(100*time.Millisecond, maxWait, func() (bool, error) {
		state, err := p.eval("__browser.pending() + ':' + __browser.html()")
		if err != nil {
			return false, err
		}
		if state != last {
			last, changed = state, time.Now()
		}
		return strings.HasPrefix(state, "0:") && time.Since(changed) >= quiet, nil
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
	// The heartbeat keeps the loop turning while the page has nothing to do.
	if _, err := p.eval("globalThis.__browser_heartbeat ??= setInterval(() => {}, 10); 0"); err != nil {
		return false, err
	}
	var (
		start    = time.Now()
		checked  time.Time
		finished bool
		doneErr  error
	)
	stop := func() bool {
		if time.Since(checked) < poll {
			return false
		}
		checked = time.Now()
		finished, doneErr = done()
		return finished || doneErr != nil || time.Since(start) >= maxWait
	}
	for {
		err := p.web.Loop().RunUntil(p.ctx, stop)
		if doneErr != nil {
			return false, doneErr
		}
		if err == nil {
			return finished, nil
		}
		if p.ctx.Err() != nil || errors.Is(err, spidermonkey.ErrTerminated) {
			return false, err
		}
		// An exception in a page callback stops the loop but not the page.
		p.log.Warn("page callback failed", "error", err)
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
