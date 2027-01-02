// Package damntest writes end-to-end tests in the style of Playwright, as plain
// Go tests and without a browser:
//
//	func TestLogin(t *testing.T) {
//		page := damntest.Open(t, server.URL+"/login")
//		page.GetByLabel("Email").Fill("alice@example.com")
//		page.GetByRole("button", "Log in").Click()
//		page.GetByText("Welcome, Alice").ExpectVisible()
//	}
//
// Every method waits until it can succeed, for at most Config.Timeout, and ends
// the test if it cannot. So they have to be called from the goroutine of the
// test, and return no errors.
//
// Unless Config.Layout is set, the pages have no layout. An element is then visible unless it or an element around
// it has the hidden attribute, is a closed dialog or details, or hides itself in
// its style attribute. Rules in style sheets do not count, nor does whether
// something covers the element.
package damntest

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/internal/bridge"
)

//go:embed locator.bundle.js
var locatorJS string

// Config holds the settings for the pages of a test. The zero value is ready to use.
type Config struct {
	// Browser opens the pages. Use one with a Jar and a LocalStorage to share a
	// login between tests. If it is nil, pages may reach private networks, which
	// servers under test are in, and load their iframes. If its Logger is nil,
	// warnings and the console go to the output of the test.
	Browser *damnbrowser.Browser
	// Timeout is how long each method waits. Zero means 5s.
	Timeout time.Duration
	// Transport is the one of Browser, for short. The one of the client of
	// httptest.NewTestServer connects pages to the server without a port.
	Transport http.RoundTripper
	// Layout is the one of Browser, for short. With one, ExpectVisible and
	// ExpectHidden see what style sheets hide, and actions fail if something covers
	// the element.
	Layout damnbrowser.Layout
}

// Page is a page under test.
type Page struct {
	t       testing.TB
	page    *damnbrowser.Page
	timeout time.Duration
	// layout is whether the layout matters.
	layout  bool
	dialogs *dialogs
}

// Open opens a page with the default settings. It is closed when the test ends.
func Open(t testing.TB, url string) *Page {
	t.Helper()
	return Config{}.Open(t, url)
}

// Open opens a page. It is closed when the test ends.
func (c Config) Open(t testing.TB, url string) *Page {
	t.Helper()
	b := damnbrowser.Browser{AllowPrivateNetwork: true, LoadFrames: true}
	if c.Browser != nil {
		b = *c.Browser
	}
	if b.Logger == nil {
		b.Logger = slog.New(slog.NewTextHandler(t.Output(), nil))
	}
	if c.Transport != nil {
		b.Transport = c.Transport
	}
	if c.Layout != nil {
		b.Layout = c.Layout
	}
	if c.Timeout == 0 {
		c.Timeout = 5 * time.Second
	}
	ds := &dialogs{log: b.Logger, answer: b.Dialogs}
	b.Dialogs = ds.show
	page, err := b.Open(t.Context(), url)
	if err != nil {
		t.Fatalf("Open(%q): %v", url, err)
	}
	t.Cleanup(page.Close)
	return &Page{t: t, page: page, timeout: c.Timeout, layout: b.Layout != nil, dialogs: ds}
}

// Browser returns the page for what this package does not cover.
func (p *Page) Browser() *damnbrowser.Page { return p.page }

// WithoutLayout returns the same page, but its methods ignore the layout. Use it
// where the layout engine has an element in the wrong place.
func (p *Page) WithoutLayout() *Page {
	q := *p
	q.layout = false
	return &q
}

// WithTimeout returns the same page with another timeout, for a step that takes
// longer: page.WithTimeout(30*time.Second).ExpectURL("/done").
func (p *Page) WithTimeout(d time.Duration) *Page {
	q := *p
	q.timeout = d
	return &q
}

// Goto opens another URL, which may be relative to the current one. The page
// stays if it asks whether to leave it and the answer is no, see OnDialog.
func (p *Page) Goto(ref string) {
	p.t.Helper()
	to, err := p.resolve(ref)
	if err == nil {
		err = p.page.Goto(to)
	}
	if err != nil && !errors.Is(err, damnbrowser.ErrStayed) {
		p.t.Fatalf("Goto(%q): %v", ref, err)
	}
}

// URL returns the current URL.
func (p *Page) URL() string {
	p.t.Helper()
	return p.Eval("location.href")
}

// Eval runs JavaScript in the page and returns its value converted to a string.
func (p *Page) Eval(src string) string {
	p.t.Helper()
	v, err := p.page.Eval(src)
	if err != nil {
		p.t.Fatalf("Eval(%q): %v", src, err)
	}
	return v
}

// Frame returns the page in an iframe, which a CSS selector finds.
func (p *Page) Frame(selector string) *Page {
	p.t.Helper()
	f, err := p.page.Frame(selector)
	if err != nil {
		p.t.Fatalf("Frame(%q): %v", selector, err)
	}
	return &Page{t: p.t, page: f, timeout: p.timeout, layout: p.layout, dialogs: p.dialogs}
}

// ExpectURL waits until the page is at a URL, which may be relative to the
// current one: "/items?page=2".
func (p *Page) ExpectURL(ref string) {
	p.t.Helper()
	p.attempt(fmt.Sprintf("ExpectURL(%q)", ref), false, func() (string, error) {
		to, err := p.resolve(ref)
		if err != nil {
			return "", err
		}
		at, err := p.page.Eval("location.href")
		if err != nil || at == to {
			return "", err
		}
		return "the URL is " + at, nil
	})
}

// ExpectTitle waits until the document has a title.
func (p *Page) ExpectTitle(title string) {
	p.t.Helper()
	p.attempt(fmt.Sprintf("ExpectTitle(%q)", title), false, func() (string, error) {
		got, err := p.page.Eval("document.title")
		if err != nil || got == title {
			return "", err
		}
		return fmt.Sprintf("the title is %q", got), nil
	})
}

func (p *Page) resolve(ref string) (string, error) {
	return p.page.Eval(fmt.Sprintf("new URL(%s, location.href).href", quote(ref)))
}

// attempt waits until try returns no obstacle, and ends the test otherwise.
func (p *Page) attempt(what string, acting bool, try func() (obstacle string, err error)) {
	p.t.Helper()
	obstacle, err := bridge.Attempt(p.page, acting, p.timeout, try)
	switch {
	case err != nil:
		p.t.Fatalf("%s: %v%s", what, err, p.state())
	case obstacle != "":
		p.t.Fatalf("%s: %s after %s%s", what, obstacle, p.timeout, p.state())
	}
}

// state describes the page for the message of a failed test.
func (p *Page) state() string {
	at, err := p.page.Eval("location.href")
	if err != nil {
		return ""
	}
	if u, err := url.Parse(at); err == nil {
		at = u.Redacted()
	}
	text, err := p.locators("text()")
	if err != nil {
		return "\n  at " + at
	}
	if r := []rune(text); len(r) > 1000 {
		text = string(r[:1000]) + "..."
	}
	return fmt.Sprintf("\n  at %s\n  the page says: %s", at, text)
}

// locators calls a function of js/src/locator.ts, and adds it to new documents.
func (p *Page) locators(call string) (string, error) {
	const missing = "(missing)"
	src := fmt.Sprintf(`typeof __damntest === "undefined" ? %q : __damntest.%s`, missing, call)
	v, err := p.page.Eval(src)
	if err != nil || v != missing {
		return v, err
	}
	if _, err := p.page.Eval(locatorJS + "\n;0"); err != nil {
		return "", err
	}
	return p.page.Eval(src)
}

func quote(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // only strings and steps are passed
	}
	return string(b)
}
