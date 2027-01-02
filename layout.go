package damnbrowser

import (
	"context"
	"fmt"
	"strings"

	"github.com/goccy/go-spidermonkey"
)

// Layout computes where the elements of pages are and how style sheets change
// them. The module github.com/mackee/damnlayout has one. It has to be safe for
// concurrent use, as pages can share it.
type Layout interface {
	// Window returns the size of the window in CSS pixels.
	Window() (width, height int)
	// Matches returns whether a media query applies to the window.
	Matches(media string) bool
	// Arrange lays out a document. Scripts of the page wait for it.
	Arrange(ctx context.Context, doc LayoutDocument) (Arrangement, error)
}

// LayoutDocument is a document at one moment.
type LayoutDocument struct {
	// HTML is a Snapshot in which each element has its number in the attribute
	// data-damnbrowser-id.
	HTML string
	// BaseURL is what relative URLs are resolved against.
	BaseURL string
	// Origin is the origin of the document, or "null" if it has one of its own.
	// Files that a Layout keeps are only for documents of the same origin, as they
	// can depend on its cookies.
	Origin string
	// Fetch does what Page.Fetch does, but sends cookies only to the origin of the
	// document, because scripts can learn from the layout what the files contain.
	Fetch func(ctx context.Context, url string) (body []byte, contentType string, err error)
}

// Arrangement is the layout of a document. Elements are known by their number. It
// is used by one goroutine at a time.
type Arrangement interface {
	// Box returns where an element is. It is zero if there is no such element.
	Box(id int) Box
	// Style returns the value of a CSS property as getComputedStyle does.
	Style(id int, property string) string
	// At returns the topmost element at a point of the window, or -1.
	At(x, y float64) int
	// Close is called once the document has changed or is gone.
	Close()
}

// Box is the place of an element in CSS pixels. Nobody has scrolled.
type Box struct {
	// X and Y are the distance from the upper left corner of the page, and Width
	// and Height the size, after transforms.
	X, Y, Width, Height float64
	// The others are what scripts read from properties like offsetLeft.
	OffsetLeft, OffsetTop, OffsetWidth, OffsetHeight float64
	ClientLeft, ClientTop, ClientWidth, ClientHeight float64
	ScrollWidth, ScrollHeight                        float64
	// Visible is whether the element takes up space and CSS does not hide it.
	Visible bool
}

// arrange replaces the layout of the document.
func (d *document) arrange(html, base string) error {
	d.dropArrangement()
	fetch := func(ctx context.Context, url string) ([]byte, string, error) { return d.fetch(ctx, measuring, url) }
	a, err := d.page.layout.Arrange(d.ctx, LayoutDocument{HTML: html, BaseURL: base, Origin: d.origin(), Fetch: fetch})
	if err != nil {
		return fmt.Errorf("layout: %w", err)
	}
	d.arrangement = a
	return nil
}

func (d *document) dropArrangement() {
	if d.arrangement != nil {
		d.arrangement.Close()
		d.arrangement = nil
	}
}

// layoutCall does what js/src/layout.ts asks for.
func (d *document) layoutCall(args []spidermonkey.Value) (spidermonkey.Value, error) {
	layout := d.page.layout
	if layout == nil {
		return spidermonkey.ValueOf(""), nil
	}
	switch operation := args[0].String(); operation {
	case "window":
		width, height := layout.Window()
		return spidermonkey.ValueOf(fmt.Sprintf("%d %d", width, height)), nil
	case "matches":
		return spidermonkey.ValueOf(layout.Matches(args[1].String())), nil
	case "arrange":
		return spidermonkey.Undefined(), d.arrange(args[1].String(), args[2].String())
	default:
		if d.arrangement == nil {
			return nil, fmt.Errorf("layout: %s before arrange", operation)
		}
	}
	switch args[0].String() {
	case "box":
		b := d.arrangement.Box(int(args[1].Float()))
		visible := 0
		if b.Visible {
			visible = 1
		}
		return spidermonkey.ValueOf(strings.Trim(fmt.Sprint([]any{
			b.X, b.Y, b.Width, b.Height, b.OffsetLeft, b.OffsetTop, b.OffsetWidth, b.OffsetHeight,
			b.ClientLeft, b.ClientTop, b.ClientWidth, b.ClientHeight, b.ScrollWidth, b.ScrollHeight, visible,
		}), "[]")), nil
	case "style":
		return spidermonkey.ValueOf(d.arrangement.Style(int(args[1].Float()), args[2].String())), nil
	case "at":
		return spidermonkey.ValueOf(d.arrangement.At(args[1].Float(), args[2].Float())), nil
	}
	return nil, fmt.Errorf("layout: unknown operation %q", args[0].String())
}
