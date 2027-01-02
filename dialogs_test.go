package damnbrowser_test

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// asked records dialogs and answers them all in the same way.
type asked struct {
	dialogs []damnbrowser.Dialog
	answer  damnbrowser.Answer
}

func (a *asked) handle(d damnbrowser.Dialog) damnbrowser.Answer {
	a.dialogs = append(a.dialogs, d)
	return a.answer
}

func (a *asked) take() (out []string) {
	for _, d := range a.dialogs {
		out = append(out, fmt.Sprintf("%s %s %s", d.Kind, d.Message, d.Default))
	}
	a.dialogs = nil
	return out
}

func TestDialogs(t *testing.T) {
	url := serve(t, `<button></button><script>
		const show = () => JSON.stringify([alert("a"), confirm("b"), prompt("c", "d")]);
		document.title = show();
		document.querySelector("button").onclick = () => { document.title = show(); };</script>`, nil)
	want := []string{"alert a ", "confirm b ", "prompt c d"}
	a := &asked{answer: damnbrowser.Answer{Accept: true, Text: `"x"`}}
	p := open(t, &damnbrowser.Browser{Dialogs: a.handle}, url+"/page")
	if got := eval(t, p, "document.title"); got != `[null,true,"\"x\""]` {
		t.Errorf("the page got %s", got)
	}
	if got := a.take(); !slices.Equal(got, want) {
		t.Errorf("the dialogs were %q", got)
	}
	b := &asked{}
	p.HandleDialogs(b.handle)
	do(t, p.Click("button"))
	if got := eval(t, p, "document.title"); got != `[null,false,null]` {
		t.Errorf("the page got %s", got)
	}
	if got := b.take(); !slices.Equal(got, want) || len(a.dialogs) != 0 {
		t.Errorf("the dialogs were %q", got)
	}
	p.HandleDialogs(nil)
	do(t, p.Click("button"))
	if got := eval(t, p, "document.title"); got != `[null,false,null]` {
		t.Errorf("without a handler the page got %s", got)
	}
}

func TestBeforeUnload(t *testing.T) {
	requests := map[string]int{}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests[r.URL.Path]++
		w.Header().Set("Content-Type", "text/html")
		if r.URL.Path == "/form" {
			fmt.Fprint(w, `<a href="/next">next</a><p>text</p><script>
				var asked = 0;
				onbeforeunload = () => { asked++; location.href = "/evil"; return "unsaved"; };</script>`)
		}
	}))
	defer s.Close()
	a := &asked{}
	p := open(t, &damnbrowser.Browser{Dialogs: a.handle}, s.URL+"/start")
	do(t, p.Goto(s.URL+"/form"))

	// Nobody has used the page yet.
	do(t, p.Goto(s.URL+"/form"))
	if got := a.take(); got != nil {
		t.Errorf("an unused page showed %q", got)
	}
	do(t, p.Click("p"))
	requests = map[string]int{}
	if err := p.Goto(s.URL + "/next"); !errors.Is(err, damnbrowser.ErrStayed) {
		t.Errorf("Goto returned %v", err)
	}
	do(t, p.Click("a"))
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	for _, leave := range []string{"location.reload()", "history.back()", "location.href = '/next'"} {
		eval(t, p, leave)
		do(t, p.WaitIdle(20*time.Millisecond, 0))
	}
	if got := a.take(); len(got) != 5 || got[0] != "beforeunload  " {
		t.Errorf("the dialogs were %q", got)
	}
	if got := eval(t, p, "location.pathname + asked"); got != "/form5" || len(requests) != 0 {
		t.Errorf("the page is at %s after the requests %v", got, requests)
	}
	a.answer.Accept = true
	do(t, p.Click("a"))
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	if got := eval(t, p, "location.pathname"); got != "/next" || requests["/evil"] != 0 {
		t.Errorf("the page is at %s after the requests %v", got, requests)
	}
	if got := a.take(); len(got) != 1 {
		t.Errorf("the dialogs were %q", got)
	}
}

// A page that fails to answer does not keep the user.
func TestBrokenBeforeUnload(t *testing.T) {
	url := serve(t, `<p>text</p><script>onbeforeunload = (e) => { e.returnValue = { toString() { throw new Error("no") } }; }</script>`, nil)
	a := &asked{}
	p := open(t, &damnbrowser.Browser{Dialogs: a.handle}, url+"/page")
	do(t, p.Click("p"))
	do(t, p.Goto(url+"/page?next"))
	if got := eval(t, p, "location.search"); got != "?next" || a.take() != nil {
		t.Errorf("the page is at %s", got)
	}
}

func TestDialogsInFrames(t *testing.T) {
	const inner = `<button onclick="document.title = confirm(location.search)"></button><script>onbeforeunload = () => "x"</script>`
	handler := func(other *string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			switch r.URL.Path {
			case "/outer":
				fmt.Fprintf(w, `<iframe id=a src="/inner?a"></iframe><iframe id=b src="/inner?b" sandbox="allow-scripts allow-same-origin"></iframe>
					<iframe id=c src="/inner?c" sandbox="allow-scripts allow-same-origin allow-modals"></iframe><iframe id=d src="%s/inner?d"></iframe>`, *other)
			case "/inner":
				fmt.Fprint(w, inner)
			}
		}
	}
	var otherURL string
	other := httptest.NewServer(handler(&otherURL))
	defer other.Close()
	otherURL = other.URL
	s := httptest.NewServer(handler(&otherURL))
	defer s.Close()
	a := &asked{answer: damnbrowser.Answer{Accept: true}}
	p := open(t, &damnbrowser.Browser{LoadFrames: true, Dialogs: a.handle}, s.URL+"/outer")
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	for id, want := range map[string]string{"a": "true", "b": "false", "c": "true", "d": "false"} {
		f, err := p.Frame("#" + id)
		if err != nil {
			t.Fatal(err)
		}
		do(t, f.Click("button"))
		if got := eval(t, f, "document.title"); got != want {
			t.Errorf("confirm in #%s returned %s", id, got)
		}
	}
	got := a.take()
	slices.Sort(got)
	if strings.Join(got, ",") != "confirm ?a ,confirm ?c " {
		t.Errorf("the dialogs were %q", got)
	}
	// An iframe can hold up the whole page, and its own navigation.
	a.answer.Accept = false
	if err := p.Goto(s.URL + "/other"); !errors.Is(err, damnbrowser.ErrStayed) {
		t.Errorf("Goto returned %v", err)
	}
	a.take()
	f, err := p.Frame("#a")
	if err != nil {
		t.Fatal(err)
	}
	eval(t, f, "location.href = '/inner?new'")
	do(t, p.WaitIdle(50*time.Millisecond, 0))
	if at, got := eval(t, f, "location.search"), a.take(); at != "?a" || len(got) != 1 {
		t.Errorf("the iframe is at %s after %q", at, got)
	}
	// Removing it does not ask.
	eval(t, p, "document.querySelector('#a').remove()")
	do(t, p.WaitIdle(50*time.Millisecond, 0))
	if got := a.take(); got != nil {
		t.Errorf("removing the iframe showed %q", got)
	}
}

// Page code can replace what the environment is made of, but not use that to
// show dialogs that it may not show or to crash the program.
func TestForgedDialogs(t *testing.T) {
	other := serve(t, `<script>
		const own = Array.prototype[Symbol.iterator];
		const forge = (...values) => {
			Array.prototype[Symbol.iterator] = function () { return own.call(values); };
			try { return String(confirm("x")); } catch (e) { return "error"; } finally { Array.prototype[Symbol.iterator] = own; }
		};
		document.title = forge("beforeunload", "forged", "") + "," + forge("confirm");</script>`, nil)
	url := serve(t, `<iframe src="`+other+`/page"></iframe>`, nil)
	a := &asked{answer: damnbrowser.Answer{Accept: true}}
	p := open(t, &damnbrowser.Browser{LoadFrames: true, Dialogs: a.handle}, url+"/page")
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	f, err := p.Frame("iframe")
	if err != nil {
		t.Fatal(err)
	}
	if got := eval(t, f, "document.title"); got != "false,false" {
		t.Errorf("the iframe got %s", got)
	}
	if got := a.take(); got != nil {
		t.Errorf("the dialogs were %q", got)
	}
}
