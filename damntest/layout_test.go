package damntest_test

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/damntest"
)

// fakeLayout takes the box of an element from its class.
type fakeLayout map[string]damnbrowser.Box

func (fakeLayout) Window() (width, height int) { return 800, 600 }
func (fakeLayout) Matches(string) bool         { return false }
func (f fakeLayout) Arrange(_ context.Context, doc damnbrowser.LayoutDocument) (damnbrowser.Arrangement, error) {
	return arrangement{f, regexp.MustCompile(`<[a-z][^>]* data-damnbrowser-id="\d+">`).FindAllString(doc.HTML, -1)}, nil
}

type arrangement struct {
	fakeLayout
	tags []string
}

func (arrangement) Style(int, string) string { return "" }
func (arrangement) Close()                   {}

func (a arrangement) Box(id int) damnbrowser.Box {
	for class, box := range a.fakeLayout {
		if strings.Contains(a.tags[id], `class="`+class+`"`) {
			return box
		}
	}
	return damnbrowser.Box{Width: 10, Height: 10, Visible: true}
}

// At has a div above everything at 500, 500.
func (a arrangement) At(x, y float64) int {
	if x == 500 && y == 500 {
		return slices.IndexFunc(a.tags, func(tag string) bool { return strings.HasPrefix(tag, "<div") })
	}
	return -1
}

func TestLayout(t *testing.T) {
	t.Parallel()
	url := serve(t)
	f := &failing{TB: t}
	layout := fakeLayout{"gone": {}, "under": {X: 490, Y: 490, Width: 20, Height: 20, Visible: true}, "below": {X: 1, Y: 900, Width: 20, Height: 20, Visible: true}}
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
	if !strings.Contains(f.message, "the browser has no Layout") {
		t.Errorf("the message is %q", f.message)
	}
}
