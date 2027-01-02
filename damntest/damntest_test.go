package damntest_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/damntest"
)

const todo = `<!DOCTYPE html><title>Todo</title><h1>Todo</h1>
<form><label>New item <input placeholder="What to do" required></label><select aria-label="Priority"><option value=1>Low<option value=2>High</select><button>Add</button></form>
<p role=alert></p><ul></ul><label><input type=checkbox id=all> Show all</label><a href="/about?x=1#top">About</a>
<script>
const list = document.querySelector("ul"), input = document.querySelector("form input"), alert = document.querySelector("[role=alert]");
input.addEventListener("blur", () => { if (!input.value) alert.textContent = "Required"; });
document.querySelector("form").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value + " (" + document.querySelector("select").value + ")";
  input.value = "";
  setTimeout(() => {
    const li = document.createElement("li"), button = document.createElement("button");
    button.textContent = "Delete";
    button.onclick = () => setTimeout(() => li.remove(), 50);
    li.append(text, button);
    list.append(li);
  }, 50);
});
</script>`

func serve(t *testing.T) string {
	pages := map[string]string{
		"/":       todo,
		"/about":  `<title>About</title><h1>About us</h1><img alt=Logo title=Us><p data-testid=text>Hello   <b>there</b></p><button disabled>Off</button><div hidden>Secret</div>`,
		"/styled": `<script>var clicks = 0; addEventListener("click", () => clicks++)</script><p class="gone">Gone</p><p>Plain</p><button class="under">Under</button><input type=checkbox class="under"><p class="below">Below</p><div></div>`,
		"/framed": `<iframe id=f src="/"></iframe>`,
		"/dialogs": `<title>Form</title><button onclick="document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Delete</button>
			<button onclick="document.title = prompt('Name?', 'Alice')">Rename</button><input aria-label=Name>
			<a href="/about">About</a><script>addEventListener("beforeunload", (e) => { if (document.querySelector("input").value) e.preventDefault(); })</script>`,
		"/late":   `<div id=root></div><script>var n = 0; setInterval(() => { document.getElementById('root').innerHTML = "<button onclick='document.title = ++n'>Again</button>"; }, 1)</script>`,
		"/switch": `<button role=switch aria-checked=false aria-label=Wifi onclick="setTimeout(() => this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true'), 30)"></button>`,
	}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, pages[r.URL.Path])
	}))
	t.Cleanup(s.Close)
	return s.URL
}

// The documentation shows this test.
func TestExample(t *testing.T) { testShopping(t) }

func TestPage(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/")
	page.ExpectTitle("Todo")
	page.ExpectURL("/")

	input := page.GetByLabel("new item")
	input.Press("x")
	input.ExpectFocused()
	input.ExpectValue("x")
	input.Fill("")
	input.Blur()
	page.GetByRole("alert").ExpectText("Required")

	for _, item := range []string{"Milk", "Milk tea"} {
		page.GetByPlaceholder("What to do").Fill(item)
		page.GetByRole("combobox", "Priority").Select("High")
		page.GetByRole("button", "Add").Click()
		page.GetByText(item).Last().ExpectVisible()
	}
	rows := page.GetByRole("listitem")
	rows.ExpectCount(2)
	rows.First().ExpectContainsText("Milk (2)")
	rows.HasText("tea").GetByRole("button").Click()
	page.GetByText("Milk tea").ExpectHidden()
	rows.Has(page.GetByText("Delete")).Locator("button").Nth(0).ExpectEnabled()
	if n := rows.Count(); n != 1 {
		t.Errorf("%d rows are left, want 1", n)
	}

	all := page.GetByLabel("Show all")
	all.ExpectUnchecked()
	all.Check()
	all.Check()
	all.ExpectChecked()
	all.Uncheck()
	all.ExpectUnchecked()

	page.GetByRole("link", "About").Click()
	page.ExpectURL("/about?x=1#top")
	page.GetByRole("heading", "About us").Exact().ExpectVisible()
	page.GetByAltText("logo").ExpectAttribute("title", "Us")
	page.GetByTitle("us").ExpectVisible()
	if got := page.GetByTestID("text").Text(); got != "Hello there" {
		t.Errorf("the text is %q", got)
	}
	if got := page.GetByTestID("text").Eval("(e) => e.children.length"); got != "1" {
		t.Errorf("Eval returns %q", got)
	}
	page.GetByRole("button", "Off").ExpectDisabled()
	page.GetByText("Secret").ExpectHidden()
	page.Goto("/")
	page.GetByRole("heading", "Todo").ExpectVisible()
	if got := page.Eval("1 + 1"); got != "2" || !strings.HasSuffix(page.URL(), "/") || page.Browser().StatusCode() != 200 {
		t.Errorf("got %s at %s", got, page.URL())
	}
}

func TestFrame(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/framed")
	frame := page.Frame("#f")
	frame.GetByLabel("New item").Fill("Inside")
	frame.GetByRole("button", "Add").Click()
	frame.GetByText("Inside").ExpectVisible()
	page.GetByText("Inside").ExpectHidden()
}

// An element that a page replaces all the time is still there when it is used.
func TestReplacedElement(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/late")
	for i := range 5 {
		page.GetByRole("button", "Again").Click()
		page.ExpectTitle(fmt.Sprint(i + 1))
	}
}

func TestSwitch(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/switch")
	wifi := page.GetByRole("switch", "Wifi")
	wifi.Check()
	wifi.ExpectChecked()
	wifi.Uncheck()
	wifi.ExpectUnchecked()
}

func TestSharedBrowser(t *testing.T) {
	t.Parallel()
	c := damntest.Config{Browser: &damnbrowser.Browser{AllowPrivateNetwork: true, LocalStorage: damnbrowser.NewLocalStorage()}}
	url := serve(t)
	c.Open(t, url+"/about").Eval("localStorage.setItem('user', 'alice')")
	if got := c.Open(t, url+"/about").Eval("localStorage.getItem('user')"); got != "alice" {
		t.Errorf("the second page sees %q", got)
	}
}

// failing records how a test fails.
type failing struct {
	testing.TB
	message string
}

func (f *failing) Helper() {}
func (f *failing) Fatalf(format string, args ...any) {
	f.message = fmt.Sprintf(format, args...)
	runtime.Goexit()
}

func TestFailures(t *testing.T) {
	t.Parallel()
	url := serve(t)
	f := &failing{TB: t}
	page := damntest.Config{Timeout: 100 * time.Millisecond}.Open(f, url+"/about")
	const about = "About us Logo Hello there Off"
	for _, test := range []struct {
		run  func(p *damntest.Page)
		want []string
	}{
		{func(p *damntest.Page) { p.GetByRole("button", "Log in").Exact().Click() },
			[]string{`GetByRole("button", "Log in").Exact().Click(): no element matches after 100ms`, "at " + url + "/about", "the page says: " + about}},
		{func(p *damntest.Page) { p.GetByText("Secret").Click() }, []string{"the element is hidden"}},
		{func(p *damntest.Page) { p.GetByRole("button").Click() }, []string{"the element is disabled"}},
		{func(p *damntest.Page) { p.Locator("h1").Fill("x") }, []string{`Locator("h1").Fill("x"): `, "cannot be filled"}},
		{func(p *damntest.Page) { p.Locator("h1, p").First().ExpectText("x") }, []string{`.First().ExpectText("x"): the text is "About us"`}},
		{func(p *damntest.Page) { p.Locator("h1, p").ExpectVisible() }, []string{"2 elements match:\n  <h1>About us</h1>"}},
		{func(p *damntest.Page) { p.Locator("p").Has(p.GetByText("x")).ExpectVisible() }, []string{`Locator("p").Has(GetByText("x")).ExpectVisible(): no element`}},
		{func(p *damntest.Page) { p.Locator("p").Nth(4).Text() }, []string{`Locator("p").Nth(4).Text(): no element`}},
		{func(p *damntest.Page) { p.Locator("p").ExpectCount(3) }, []string{"the count is 1"}},
		{func(p *damntest.Page) { p.Locator("p").Check() }, []string{"Check(): the element cannot be checked"}},
		{func(p *damntest.Page) { p.Locator("p[").Count() }, []string{`Locator("p[").Count(): `}},
		{func(p *damntest.Page) { p.ExpectURL("/other") }, []string{`ExpectURL("/other"): the URL is ` + url + "/about after"}},
		{func(p *damntest.Page) { p.WithTimeout(time.Millisecond).ExpectTitle("y") }, []string{"after 1ms"}},
		{func(p *damntest.Page) { p.ExpectTitle("x") }, []string{`the title is "About"`}},
		{func(p *damntest.Page) { p.Eval("nothing.at") }, []string{`Eval("nothing.at"): `, "nothing is not defined"}},
		{func(p *damntest.Page) { p.Goto("http://[") }, []string{`Goto("http://["): `}},
	} {
		f.message = ""
		done := make(chan struct{})
		go func() {
			defer close(done)
			test.run(page)
		}()
		<-done
		for _, want := range test.want {
			if !strings.Contains(f.message, want) {
				t.Errorf("the message is\n%s\nand lacks %q", f.message, want)
			}
		}
	}
}
