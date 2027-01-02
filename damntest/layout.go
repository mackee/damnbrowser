package damntest

import (
	"context"
	"fmt"
	"strings"

	"github.com/mackee/damnbrowser"
)

// Layout computes where elements are. The module github.com/mackee/damnlayout
// has one. Implementations have to be safe for concurrent use, as parallel
// tests can share them.
type Layout interface {
	// Measure lays out html, which is a Snapshot of page, and returns the box of
	// the element that the CSS selector matches. It can load style sheets and
	// images with page.Fetch.
	Measure(ctx context.Context, page *damnbrowser.Page, html, selector string) (Box, error)
}

// Box is what a Layout knows about an element.
type Box struct {
	// X and Y are the distance of the upper left corner from that of the page,
	// before anyone scrolls, in CSS pixels.
	X, Y, Width, Height float64
	// Visible is whether the element takes up space and CSS does not hide it.
	Visible bool
	// InWindow is whether a part of it is in the window before anyone scrolls.
	InWindow bool
	// CoveredBy describes the element that a click at the center would hit
	// instead. It is empty if there is none.
	CoveredBy string
}

// Box returns where the element is, once it is there. Config.Layout must be set.
func (l *Locator) Box() (box Box) {
	l.p.t.Helper()
	l.measured("Box()", func(b Box) string { box = b; return "" })
	return box
}

// ExpectInWindow waits until the element is visible and at least partly in the
// window, without scrolling. Config.Layout must be set.
func (l *Locator) ExpectInWindow() {
	l.p.t.Helper()
	l.measured("ExpectInWindow()", func(b Box) string {
		switch {
		case !b.Visible:
			return hiddenByCSS
		case !b.InWindow:
			return fmt.Sprintf("the element is outside the window, at %.0f, %.0f", b.X, b.Y)
		}
		return ""
	})
}

const hiddenByCSS = "the element is hidden by CSS"

func (l *Locator) measured(method string, check func(Box) string) {
	l.p.t.Helper()
	if l.p.layout == nil {
		l.p.t.Fatalf("%s.%s: Config.Layout is not set", l, method)
	}
	l.p.attempt(l.String()+"."+method, false, func() (string, error) { return l.measure(check) })
}

// measure returns what check says about the box of the element, or why there is none.
func (l *Locator) measure(check func(Box) string) (obstacle string, err error) {
	v, err := l.p.locators("call(" + quote(l.chain) + ", (e) => __browser.snapshot(e))")
	if err != nil {
		return "", err
	}
	html, found := strings.CutPrefix(v, "=")
	if !found {
		return v, nil
	}
	box, err := l.p.layout.Measure(l.p.t.Context(), l.p.page, html, "[data-damnbrowser-marked]")
	if err != nil {
		return "", fmt.Errorf("layout: %w", err)
	}
	return check(box), nil
}

// clickable returns why a user could not click the element, as far as the layout
// tells.
func clickable(b Box) string {
	switch {
	case !b.Visible:
		return hiddenByCSS
	case b.CoveredBy != "":
		return "the element is covered by " + b.CoveredBy
	}
	return ""
}

func shown(b Box) string {
	if !b.Visible {
		return hiddenByCSS
	}
	return ""
}
