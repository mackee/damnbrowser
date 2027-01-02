package damnbrowser_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mackee/damnbrowser"
)

// countingLayout gives every element the same box and counts arrangements.
type countingLayout struct {
	t              *testing.T
	opened, closed int
	fail           bool
	css            string
}

func (*countingLayout) Window() (width, height int) { return 800, 600 }
func (*countingLayout) Matches(media string) bool   { return media == "screen" }
func (l *countingLayout) Arrange(ctx context.Context, doc damnbrowser.LayoutDocument) (damnbrowser.Arrangement, error) {
	if l.fail {
		return nil, errors.New("out of order")
	}
	if !strings.HasSuffix(doc.BaseURL, "/page") && !strings.HasSuffix(doc.BaseURL, "/next") {
		l.t.Errorf("the base URL is %q", doc.BaseURL)
	}
	body, _, err := doc.Fetch(ctx, strings.TrimSuffix(strings.TrimSuffix(doc.BaseURL, "page"), "next")+"style.css")
	if err != nil {
		return nil, err
	}
	l.css = string(body)
	l.opened++
	return l, nil
}
func (*countingLayout) Box(id int) damnbrowser.Box {
	return damnbrowser.Box{X: 1.5, Y: -2, Width: float64(id), Height: 4, OffsetLeft: 5, OffsetTop: 6, OffsetWidth: 7, OffsetHeight: 8,
		ClientLeft: 9, ClientTop: 10, ClientWidth: 11, ClientHeight: 12, ScrollWidth: 13, ScrollHeight: 14, Visible: true}
}
func (*countingLayout) Style(_ int, property string) string { return "<" + property + ">" }
func (*countingLayout) At(x, y float64) int                 { return int(x + y) }
func (l *countingLayout) Close()                            { l.closed++ }

func TestLayout(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/style.css" {
			w.Write([]byte("p {}"))
			return
		}
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<!DOCTYPE html><html><head></head><body><p></p></body></html>"))
	}))
	defer s.Close()
	layout := &countingLayout{t: t}
	p, err := (&damnbrowser.Browser{AllowPrivateNetwork: true, Layout: layout}).Open(t.Context(), s.URL+"/page")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	eval := func(expr, want string) {
		t.Helper()
		if got, err := p.Eval(expr); err != nil || got != want {
			t.Errorf("%s = %q, %v, want %q", expr, got, err, want)
		}
	}
	eval("innerWidth", "800")
	eval("String(matchMedia('screen').matches)", "true")
	eval("String(matchMedia('print').matches)", "false")
	if layout.opened != 0 {
		t.Error("the layout was made before anyone asked")
	}
	eval("JSON.stringify(document.querySelector('p').getBoundingClientRect())", `{"x":1.5,"y":-2,"width":3,"height":4,"top":-2,"left":1.5,"right":4.5,"bottom":2}`)
	eval("(({offsetLeft: a, offsetTop: b, offsetWidth: c, offsetHeight: d, clientLeft: e, clientTop: f, clientWidth: g, clientHeight: h, scrollWidth: i, scrollHeight: j}) => [a,b,c,d,e,f,g,h,i,j].join())(document.querySelector('p'))", "5,6,7,8,9,10,11,12,13,14")
	eval("getComputedStyle(document.body).zIndex", "<z-index>")
	eval("document.elementFromPoint(1, 2).localName", "p")
	if layout.opened != 1 || layout.closed != 0 || layout.css != "p {}" {
		t.Errorf("%+v", layout)
	}
	eval("document.body.id = 'a'; document.body.offsetWidth", "7")
	if layout.opened != 2 || layout.closed != 1 {
		t.Errorf("after a change: %d opened, %d closed", layout.opened, layout.closed)
	}
	if err := p.Goto(s.URL + "/next"); err != nil {
		t.Fatal(err)
	}
	if layout.closed != 2 {
		t.Errorf("after leaving: %d closed", layout.closed)
	}
	layout.fail = true
	eval("document.body.getBoundingClientRect().width", "0")
	p.Close()
	if layout.opened != layout.closed {
		t.Errorf("%d opened, %d closed", layout.opened, layout.closed)
	}
}
