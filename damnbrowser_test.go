package damnbrowser_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// serve answers /page with page and every other path from files.
func serve(t *testing.T, page string, files map[string]string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := files[r.URL.Path]
		switch {
		case r.URL.Path == "/page":
			body = page
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
		case !ok:
			http.NotFound(w, r)
			return
		case strings.HasSuffix(r.URL.Path, ".js"):
			w.Header().Set("Content-Type", "text/javascript")
		}
		fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestRender(t *testing.T) {
	const show = `(t) => { document.getElementById("root").textContent = "got:" + t; }`
	tests := []struct {
		name, page string
		files      map[string]string
		want       string
		reject     string
	}{
		{
			name:  "fetch relative URL",
			page:  `<!doctype html><html><body><div id=root></div><script>fetch("/data").then(r => r.text()).then(` + show + `)</script></body></html>`,
			files: map[string]string{"/data": "fetched"},
			want:  "got:fetched",
		},
		{
			name:  "XMLHttpRequest",
			page:  `<div id=root></div><script>const x = new XMLHttpRequest(); x.open("GET", "data"); x.responseType = "json"; x.onload = () => (` + show + `)(x.response.v); x.send()</script>`,
			files: map[string]string{"/data": `{"v":"xhr"}`},
			want:  "got:xhr",
		},
		{
			name: "module with static and dynamic imports",
			page: `<title>no html or body tag</title><div id=root></div><script type=module src=/m/main.js></script>`,
			files: map[string]string{
				"/m/main.js": `import { n } from "./dep.js"; n.count++; queueMicrotask(() => import("./lazy.js").then((m) => m.run()));`,
				"/m/dep.js":  `export const n = { count: 0 };`,
				"/m/lazy.js": `import { n } from "./dep.js"; import "./main.js"; export const run = () => (` + show + `)("module" + n.count);`,
			},
			want: "got:module1",
		},
		{
			name: "module URL with empty path segments",
			page: `<div id=root></div><script type=module src="/a//https://b/main.js"></script>`,
			files: map[string]string{
				"/a//https://b/main.js": `import v from "./dep.js"; import w from "../../up.js"; (` + show + `)(v + w)`,
				"/a//https://b/dep.js":  `export default "dep"`,
				"/a//https:/up.js":      `export default "up"`,
			},
			want: "got:depup",
		},
		{
			name: "one instance per module URL",
			page: `<div id=root></div><script type=module>
				import n, { bump } from "/lib/n.js"; import m from "./lib/n.js";
				bump(); const o = await import(location.origin + "/lib/n.js"); o.bump();
				(` + show + `)([n === m, o.default === n, n.count, (await import("/lib/named.js")).a, (await import("/lib/named.js")).default])</script>`,
			files: map[string]string{
				"/lib/n.js":     `import "/lib/side.js"; const n = { count: 0 }; export { n as default }; export const bump = () => n.count++;`,
				"/lib/side.js":  `import "./deep.js"`,
				"/lib/deep.js":  ``,
				"/lib/named.js": `export const a = "a"`,
			},
			want: "got:true,true,2,a,<",
		},
		{
			name: "import() in classic scripts",
			page: `<base href="/sub/"><div id=root></div><script>Promise.all([import("./a.js"), import("/b.js")]).then((m) => (` + show + `)(m.map((x) => x.default)))</script>`,
			files: map[string]string{
				"/sub/a.js": `export default "a"`,
				"/b.js":     `import c from "./c.js"; export default "b" + c`,
				"/c.js":     `export default "c"`,
			},
			want: "got:a,bc",
		},
		{
			name: "bare module specifiers are refused",
			page: `<div id=root></div><script type=module>import("react").catch((e) => (` + show + `)(String(e).includes('"react"')))</script>`,
			want: "got:true",
		},
		{
			name:  "absolute dynamic import",
			page:  `<div id=root></div><script>import(location.origin + "/abs.js").then(m => (` + show + `)(m.default))</script>`,
			files: map[string]string{"/abs.js": `export default "absolute"`},
			want:  "got:absolute",
		},
		{
			name:  "inserted chunk script",
			page:  `<div id=root></div><script>const s = document.createElement("script"); s.src = "/chunk.js"; s.onload = () => (` + show + `)(window.chunk); document.head.appendChild(s)</script>`,
			files: map[string]string{"/chunk.js": `window.chunk = "chunk"`},
			want:  "got:chunk",
		},
		{
			name:   "scripts in HTML strings stay inert",
			page:   `<div id=root></div><script>const d = document.createElement("div"); d.innerHTML = "<script>document.title = 'ran'<\/script>"; document.body.append(d); document.body.insertAdjacentHTML("beforeEnd", "<p>adjacent</p><script>document.title = 'ran'<\/script>")</script>`,
			want:   "<p>adjacent</p>",
			reject: "<title>ran</title>",
		},
		{
			name: "content loaded when in view",
			page: `<div id=root></div><script>new IntersectionObserver(([e]) => { if (e.isIntersecting) (` + show + `)("visible") }).observe(document.getElementById("root"))</script>`,
			want: "got:visible",
		},
		{
			name: "a throwing callback does not stop the page",
			page: `<div id=root></div><script>setTimeout(() => { throw new Error("boom") }, 0); setTimeout(() => (` + show + `)("later"), 50)</script>`,
			want: "got:later",
		},
		{
			name: "setters missing from linkedom",
			page: `<div id=root></div><select><option value=a>A<option value=b>B</select><script>"use strict"; document.querySelector("select").value = "b"; document.getElementById("root").innerText = "x"; (` + show + `)(document.querySelector("select").value)</script>`,
			want: "got:b",
		},
		{
			name: "classes survive core-js",
			page: `<div id=root></div><script>
				const proto = document.createElement("span").classList.constructor.prototype;
				Object.defineProperty(proto, Symbol.iterator, { configurable: true, value: Array.prototype.values });
				const p = document.createElement("p"); p.setAttribute("class", "a b"); p.classList.add("c");
				document.body.append(p); (` + show + `)([...p.classList].join("+"))</script>`,
			want: `got:a+b+c</div>`,
		},
		{
			name: "globals replaced by polyfills",
			page: `<div id=root></div><script>
				for (const name of ["AbortController", "Blob", "DOMException", "Headers", "queueMicrotask", "structuredClone", "TextDecoder", "URL"])
					globalThis[name] = function () { throw new Error("polyfill " + name) };
				history.pushState({}, "", "/dir/x"); location.hash = "h";
				const s = document.createElement("script"); s.src = "chunk.js"; document.head.append(s);
				</script>`,
			files: map[string]string{
				"/dir/chunk.js": `const x = new XMLHttpRequest(); x.open("GET", "data"); x.onload = () => (` + show + `)(x.responseText + location.hash); x.send()`,
				"/dir/data":     "loaded",
			},
			want: "got:loaded#h",
		},
		{
			name: "class names are readable",
			page: `<div id=root></div><script>(` + show + `)(document.createElement("button").constructor.name + new XMLHttpRequest().constructor.name)</script>`,
			want: "got:HTMLButtonElementXMLHttpRequest",
		},
		{
			name: "history and location",
			page: `<div id=root></div><script>history.pushState({ a: 1 }, "", "/next?q=1#h"); (` + show + `)(location.pathname + location.search + location.hash + history.state.a)</script>`,
			want: "got:/next?q=1#h1",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			b := &damnbrowser.Browser{AllowPrivateNetwork: true}
			got, err := b.Render(t.Context(), serve(t, tt.page, tt.files)+"/page")
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(got, tt.want) {
				t.Errorf("rendered page lacks %q:\n%s", tt.want, got)
			}
			if tt.reject != "" && strings.Contains(got, tt.reject) {
				t.Errorf("rendered page contains %q:\n%s", tt.reject, got)
			}
		})
	}
}

func TestPage(t *testing.T) {
	page := `<button>add</button><ul></ul><script>document.querySelector("button").addEventListener("click", () => setTimeout(() => document.querySelector("ul").append(document.createElement("li")), 10))</script>`
	b := &damnbrowser.Browser{AllowPrivateNetwork: true}
	p, err := b.Open(t.Context(), serve(t, page, nil)+"/page")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for want := range 3 {
		if err := p.WaitIdle(100*time.Millisecond, 0); err != nil {
			t.Fatal(err)
		}
		got, err := p.Eval(`document.querySelectorAll("li").length`)
		if err != nil || got != strconv.Itoa(want) {
			t.Fatalf("after %d clicks: got %q items, %v", want, got, err)
		}
		if _, err := p.Eval(`document.querySelector("button").click()`); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPrivateNetworkIsBlocked(t *testing.T) {
	_, err := new(damnbrowser.Browser).Render(t.Context(), serve(t, "secret", nil)+"/page")
	if err == nil || !strings.Contains(err.Error(), "non-public address") {
		t.Fatalf("loopback page: got error %v, want a refusal", err)
	}
}

func TestEndlessPages(t *testing.T) {
	t.Run("DOM never quiet", func(t *testing.T) {
		t.Parallel()
		page := `<div id=root></div><script>let n = 0; setInterval(() => { document.getElementById("root").textContent = "tick" + n++ }, 20)</script>`
		b := &damnbrowser.Browser{AllowPrivateNetwork: true}
		p, err := b.Open(t.Context(), serve(t, page, nil)+"/page")
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		if err := p.WaitIdle(0, time.Second); err != nil {
			t.Fatal(err)
		}
		got, err := p.HTML()
		if err != nil || !strings.Contains(got, "tick") {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("infinite loop", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		b := &damnbrowser.Browser{AllowPrivateNetwork: true}
		start := time.Now()
		if _, err := b.Render(ctx, serve(t, `<script>for (;;) {}</script>`, nil)+"/page"); err == nil {
			t.Fatal("want a timeout error")
		}
		if took := time.Since(start); took > 6*time.Second {
			t.Fatalf("stopped after %v", took)
		}
	})
}
