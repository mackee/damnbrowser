package damnbrowser_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

func do(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestActions(t *testing.T) {
	url := serve(t, `<!doctype html><body>
		<form><input name=q><input type=checkbox name=c><select name=s><option value=1>One<option value=2>Two</select>
		<textarea name=t></textarea><button name=b value=go>Go</button></form>
		<a href="#there">there</a><p id=out></p>
		<script>
			globalThis.out = document.querySelector("#out");
			document.querySelector("form").addEventListener("submit", (e) => {
				e.preventDefault();
				fetch("/echo").then((r) => r.text()).then((t) => { out.textContent = t + new URLSearchParams(new FormData(e.target, e.submitter)); });
			});
			addEventListener("hashchange", () => { out.textContent = location.hash; });
		</script>`, map[string]string{"/echo": "sent:"})
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	do(t, p.Fill("[name=q]", "a b"))
	do(t, p.Click("[name=c]"))
	do(t, p.Select("select", "Two"))
	do(t, p.Press("textarea", "x"))
	do(t, p.Click("button"))
	do(t, p.WaitIdle(100*time.Millisecond, 0))
	if got, want := eval(t, p, "out.textContent"), "sent:q=a+b&c=on&s=2&t=x&b=go"; got != want {
		t.Errorf("the form sent %q, want %q", got, want)
	}
	do(t, p.Press("[name=q]", "Enter"))
	do(t, p.WaitIdle(100*time.Millisecond, 0))
	do(t, p.Click("a"))
	do(t, p.WaitIdle(100*time.Millisecond, 0))
	if got := eval(t, p, "out.textContent + ' ' + location.hash"); got != "#there #there" {
		t.Errorf("the link led to %q", got)
	}
}

func TestPageErrorsDoNotFailActions(t *testing.T) {
	url := serve(t, `<button onclick="this.textContent = 1; throw new Error('boom')"></button>`, nil)
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	do(t, p.Click("button"))
	if got := eval(t, p, "document.querySelector('button').textContent"); got != "1" {
		t.Errorf("the button shows %q, want 1", got)
	}
}

func TestActionsWait(t *testing.T) {
	url := serve(t, `<body><script>
		setTimeout(() => { document.body.innerHTML = "<button disabled onclick='this.textContent = 1'></button>"; }, 50);
		setTimeout(() => { document.querySelector("button").disabled = false; }, 150);</script>`, nil)
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	do(t, p.Click("button"))
	if got := eval(t, p, "document.querySelector('button').textContent"); got != "1" {
		t.Errorf("the button shows %q, want 1", got)
	}
}

func TestActionErrors(t *testing.T) {
	damnbrowser.SetActionWait(t, 60*time.Millisecond)
	url := handle(t, func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `<button disabled>x</button><input readonly><select><option>a</select><p>text</p>`)
	})
	p := open(t, &damnbrowser.Browser{}, url)
	for _, tt := range []struct {
		err  error
		want string
	}{
		{p.Click("#none"), "click #none: no element matches after 60ms"},
		{p.Click("button"), "click button: the element is disabled after 60ms"},
		{p.Click(":::"), "click :::"},
		{p.Fill("input", "x"), "fill input: the element is read-only"},
		{p.Fill("p", "x"), "a p element cannot be filled"},
		{p.Press("input", "Hyper"), `unknown key "Hyper"`},
		{p.Select("select", "b"), `select select: no enabled option is "b"`},
		{p.Select("p", "b"), "a p element has no options"},
	} {
		if tt.err == nil || !strings.Contains(tt.err.Error(), tt.want) {
			t.Errorf("got error %v, want %s", tt.err, tt.want)
		}
	}
}

func TestActionsComeAfterDueTimers(t *testing.T) {
	url := serve(t, `<title>page</title><form action=/left><button>x</button></form><script>
		setTimeout(() => setTimeout(() => {
			document.querySelector("form").onsubmit = () => { document.title = "handled"; return false; };
		}));</script>`, nil)
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	do(t, p.Click("button"))
	do(t, p.WaitIdle(50*time.Millisecond, 0))
	if got := eval(t, p, "document.title"); got != "handled" {
		t.Errorf("the title is %q, want handled", got)
	}
}
