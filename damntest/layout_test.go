package damntest_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/damntest"
)

// fakeLayout takes the box of an element from its class.
type fakeLayout map[string]damntest.Box

func (f fakeLayout) Measure(_ context.Context, _ *damnbrowser.Page, html, selector string) (damntest.Box, error) {
	_, after, found := strings.Cut(html, strings.Trim(selector, "[]"))
	if !found {
		return damntest.Box{}, errors.New("no element is marked")
	}
	before := html[:len(html)-len(after)]
	tag := before[strings.LastIndex(before, "<"):]
	for class, box := range f {
		if strings.Contains(tag, `class="`+class+`"`) {
			return box, nil
		}
	}
	return damntest.Box{Visible: true, InWindow: true}, nil
}

func TestLayout(t *testing.T) {
	t.Parallel()
	url := serve(t)
	f := &failing{TB: t}
	layout := fakeLayout{"gone": {}, "under": {Visible: true, InWindow: true, CoveredBy: "<div>"}, "below": {Visible: true, X: 1, Y: 900}}
	page := damntest.Config{Layout: layout, Timeout: 200 * time.Millisecond}.Open(f, url+"/styled")
	for _, test := range []struct {
		run  func()
		want string
	}{
		{func() { page.GetByText("Gone").ExpectVisible() }, "ExpectVisible(): the element is hidden by CSS after 200ms"},
		{func() { page.GetByText("Gone").ExpectHidden() }, ""},
		{func() { page.GetByText("Nothing").ExpectHidden() }, ""},
		{func() { page.GetByText("Plain").ExpectVisible() }, ""},
		{func() { page.GetByText("Plain").ExpectHidden() }, "ExpectHidden(): the element is visible"},
		{func() { page.GetByText("Plain").Click() }, ""},
		{func() { page.GetByText("Gone").Click() }, "the element is hidden by CSS"},
		{func() { page.GetByText("Under").Click() }, "Click(): the element is covered by <div>"},
		{func() { page.GetByText("Under").Press("Enter") }, ""},
		{func() { page.GetByRole("checkbox").Check() }, "Check(): the element is covered by <div>"},
		{func() { page.GetByText("Below").Click() }, ""},
		{func() { page.GetByText("Below").ExpectInWindow() }, "the element is outside the window, at 1, 900"},
		{func() { page.GetByText("Gone").ExpectInWindow() }, "hidden by CSS"},
		{func() { page.GetByText("Plain").ExpectInWindow() }, ""},
		{func() { page.GetByText("Nothing").Box() }, "no element matches"},
		{func() {
			if box := page.GetByText("Below").Box(); box.Y != 900 {
				t.Errorf("the box is %v", box)
			}
		}, ""},
	} {
		f.message = ""
		done := make(chan struct{})
		go func() { defer close(done); test.run() }()
		<-done
		if test.want == "" && f.message != "" || !strings.Contains(f.message, test.want) {
			t.Errorf("the message is\n%s\nand not %q", f.message, test.want)
		}
	}
	page.WithoutLayout().GetByText("Under").Click()
	if got := page.Eval("clicks"); got != "4" {
		t.Errorf("the page was clicked %s times", got)
	}
}

func TestNoLayout(t *testing.T) {
	t.Parallel()
	f := &failing{TB: t}
	page := damntest.Open(f, serve(t)+"/about")
	done := make(chan struct{})
	go func() { defer close(done); page.Locator("h1").ExpectInWindow() }()
	<-done
	if !strings.Contains(f.message, "Config.Layout is not set") {
		t.Errorf("the message is %q", f.message)
	}
}
