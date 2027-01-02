package damnbrowser_test

import (
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// Classic scripts share what they declare at the top level.
func TestTopLevelDeclarations(t *testing.T) {
	url := serve(t, `<p id=p></p>
		<script>const a = 1; let b = 2; class C {}; var v = 3; function f() {}</script>
		<script>b++; var first = [a, b, typeof C, v, typeof f].join();</script>
		<script>var skipped = true; const a = 2;</script>
		<script>"use strict"; let broken = missing;</script>
		<script src=/outer.js></script>
		<script type=module>window.inModule = [a, b, d].join();</script>
		<script>
			var order = [];
			Promise.resolve().then(() => order.push("promise", document.currentScript.id));
			order.push("script");
		</script>
		<script>order.push("next");</script>
		<button onclick="window.clicked = a + d"></button>
		<script>
			const late = document.createElement("script");
			late.src = "/late.js";
			document.body.append(late);
			Promise.resolve().then(() => order.push("after"));
			const inline = document.createElement("script");
			inline.textContent = 'order.push("inserted " + a)';
			document.body.append(inline);
			order.push("rest");
		</script>`, map[string]string{
		"/outer.js": `const d = a + 3;`,
		"/late.js":  `const e = d + 1; document.querySelector("p").textContent = e;`,
	})
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	if ok, err := p.WaitFor("typeof e === 'number'", 0); !ok || err != nil {
		t.Fatalf("the script that was inserted did not run: %v", err)
	}
	do(t, p.Click("button"))
	for src, want := range map[string]string{
		"first": "1,3,function,3,function", "typeof skipped": "undefined", "inModule": "1,3,4", "clicked": "5",
		"document.querySelector('p').textContent": "5", "order.join()": "script,promise,,next,inserted 1,rest,after",
		"String(window.a) + window.v": "undefined3",
	} {
		if got := eval(t, p, src); got != want {
			t.Errorf("%s is %s, want %s", src, got, want)
		}
	}
}

// Names of a page must not get in the way of the environment, which needs the
// built-in objects of the same names.
func TestHiddenGlobals(t *testing.T) {
	url := serve(t, `<div><p>x</p></div><button>b</button><input><script>
		class Map {} class Set {} class WeakMap {} class WeakSet {} class Symbol {} class Error {} class Reflect {}
		class Promise {} class Proxy {} class RegExp {} class String {} class Number {} class Date {} class TypeError {}
		const Array = 0, Object = 0, JSON = 0, Math = 0, console = 0, Node = 0, Event = 0, Element = 0, URL = 0, parseInt = 0;
	</script><script>
		document.querySelector("button").addEventListener("click", () => {
			const { body } = document;
			body.insertAdjacentHTML("beforeend", "<ul><li class=x>1</li></ul>");
			localStorage.setItem("k", "v");
			history.pushState({ a: 1 }, "", "/next");
			fetch("/data").then((r) => r.text()).then((s) => { body.querySelector("li.x").textContent = s; });
		});
	</script>`, map[string]string{"/data": "loaded"})
	p := open(t, &damnbrowser.Browser{}, url+"/page")
	do(t, p.Click("button"))
	do(t, p.Fill("input", "text"))
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	html, err := p.Snapshot()
	if err != nil || !strings.Contains(html, `<li class="x">loaded</li>`) || !strings.Contains(html, `value="text"`) {
		t.Errorf("the page is %s: %v", html, err)
	}
	do(t, p.Goto(url+"/page?2"))
}

// Timers without a delay run in the order in which they were set.
func TestTimerOrder(t *testing.T) {
	p := open(t, &damnbrowser.Browser{}, serve(t, `<script>
		var order = [];
		const once = setInterval(() => { order.push("interval"); clearInterval(once); }, 0);
		setTimeout((...args) => order.push("timeout", ...args), 0, "a", "b");
		const again = setInterval(() => { order.push("last"); clearInterval(again); });
		setTimeout(() => order.push("negative"), -5);
	</script>`, nil)+"/page")
	if ok, err := p.WaitFor("order.length === 6", 0); !ok || err != nil {
		t.Fatalf("not all timers ran: %v", err)
	}
	if got := eval(t, p, "order.join()"); got != "interval,timeout,a,b,last,negative" {
		t.Errorf("the order is %s", got)
	}
}
