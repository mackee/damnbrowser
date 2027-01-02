package damnbrowser_test

import (
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// site serves pages. In their HTML, SELF is its origin and OTHER the same server
// as another site.
type site struct {
	t           *testing.T
	self, other string
	mux         *http.ServeMux
	log         *strings.Builder
	browser     *damnbrowser.Browser
}

func newSite(t *testing.T) *site {
	s := &site{t: t, mux: http.NewServeMux(), log: &strings.Builder{}}
	srv := httptest.NewServer(s.mux)
	t.Cleanup(srv.Close)
	s.self = srv.URL
	s.other = strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	s.browser = &damnbrowser.Browser{AllowPrivateNetwork: true, LoadFrames: true, Logger: slog.New(slog.NewTextHandler(s.log, nil))}
	return s
}

func (s *site) page(path, html string, header ...string) {
	s.mux.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		for i := 0; i < len(header); i += 2 {
			w.Header().Add(header[i], s.fill(header[i+1]))
		}
		fmt.Fprint(w, s.fill(html))
	})
}

func (s *site) fill(text string) string {
	return strings.NewReplacer("SELF", s.self, "OTHER", s.other).Replace(text)
}

func (s *site) open(path string) *damnbrowser.Page {
	s.t.Helper()
	p, err := s.browser.Open(s.t.Context(), s.self+path)
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(p.Close)
	return p
}

func (s *site) frame(p *damnbrowser.Page, selector string) *damnbrowser.Page {
	s.t.Helper()
	f, err := p.Frame(selector)
	if err != nil {
		s.t.Fatal(err)
	}
	return f
}

func (s *site) wait(p *damnbrowser.Page, expr string) {
	s.t.Helper()
	ok, err := p.WaitFor(s.fill(expr), 3*time.Second)
	if err != nil || !ok {
		html, _ := p.HTML()
		s.t.Fatalf("WaitFor(%s) = %v, %v\n%s\n%s", s.fill(expr), ok, err, html, s.log)
	}
}

func (s *site) eval(p *damnbrowser.Page, expr string) string {
	s.t.Helper()
	got, err := p.Eval(s.fill(expr))
	if err != nil {
		s.t.Fatalf("Eval(%s): %v", s.fill(expr), err)
	}
	return got
}

func (s *site) want(p *damnbrowser.Page, expr, want string) {
	s.t.Helper()
	if got := s.eval(p, expr); got != s.fill(want) {
		s.t.Errorf("%s = %q, want %q", expr, got, s.fill(want))
	}
}

// answering replies to each message with what it has learned about it.
const answering = `<button>send</button><p></p><script>
addEventListener("message", (e) => {
  document.querySelector("p").textContent = e.data.text;
  e.source.postMessage({ echo: e.data, origin: e.origin, parent: e.source === parent }, e.origin);
});
document.querySelector("button").onclick = () => parent.postMessage("clicked", "*");
</script>`

func TestFrameMessages(t *testing.T) {
	for _, origin := range []string{"SELF", "OTHER"} {
		t.Run(origin, func(t *testing.T) {
			s := newSite(t)
			s.page("/", `<iframe src="`+origin+`/inner"></iframe><script>
var got = [], loads = [];
const frame = document.querySelector("iframe");
frame.onload = () => { loads.push("frame"); frame.contentWindow.postMessage({ text: "牛乳", at: new Date(5), map: new Map([[1, frame.src]]) }, "`+origin+`"); };
addEventListener("load", () => loads.push("window"));
addEventListener("message", (e) => got.push([e.data, e.origin, e.source === frame.contentWindow]));
</script>`)
			s.page("/inner", answering)
			p := s.open("/")
			s.wait(p, "got.length === 1")
			s.want(p, "loads.join()", "frame,window")
			s.want(p, "JSON.stringify(got[0].slice(1))", `["`+origin+`",true]`)
			s.want(p, "JSON.stringify([got[0][0].origin, got[0][0].parent, got[0][0].echo.at.getTime(), got[0][0].echo.map.get(1)])", `["SELF",true,5,"`+origin+`/inner"]`)

			f := s.frame(p, "iframe")
			s.want(f, "document.querySelector('p').textContent", "牛乳")
			s.want(f, "[parent === window, top === parent, window.frameElement, self === window].join()", "false,true,,true")
			if err := f.Click("button"); err != nil {
				t.Fatal(err)
			}
			s.wait(p, "got.length === 2")
			s.want(p, "got[1][0]", "clicked")
		})
	}
}

func TestFrameTargetOrigin(t *testing.T) {
	s := newSite(t)
	s.page("/", `<iframe src="OTHER/inner"></iframe>`)
	s.page("/inner", `<script>var got = []; addEventListener("message", (e) => got.push(e.data))</script>`)
	p := s.open("/")
	f := s.frame(p, "iframe")
	s.eval(p, `for (const origin of ["SELF", "/", "https://example.com", "OTHER/any/path"]) frames0().postMessage(origin, origin);
function frames0() { return document.querySelector("iframe").contentWindow }`)
	s.wait(f, "got.length > 0")
	s.want(f, "got.join()", "OTHER/any/path")
	if n := strings.Count(s.log.String(), "message lost"); n != 3 {
		t.Errorf("%d lost messages were reported, want 3:\n%s", n, s.log)
	}
	if got, _ := p.Eval(`try { frames0().postMessage(1, "nonsense") } catch (e) { e.name }`); got != "SyntaxError" {
		t.Errorf("invalid origin: %q", got)
	}
	if got, _ := p.Eval(`try { frames0().document } catch (e) { e.name }`); got != "SecurityError" {
		t.Errorf("document of the other window: %q", got)
	}
}

func TestFramePolicies(t *testing.T) {
	tests := []struct {
		name, outer, inner string
		page, frame        []string
		attributes, err    string
	}{
		{name: "nothing said", inner: "OTHER"},
		{name: "deny", inner: "SELF", frame: []string{"X-Frame-Options", "DENY"}, err: "X-Frame-Options is deny"},
		{name: "sameorigin", inner: "SELF", frame: []string{"X-Frame-Options", "SAMEORIGIN"}},
		{name: "sameorigin from elsewhere", inner: "OTHER", frame: []string{"X-Frame-Options", "SameOrigin"}, err: "X-Frame-Options is sameorigin"},
		{name: "contradiction", inner: "SELF", frame: []string{"X-Frame-Options", "SAMEORIGIN", "X-Frame-Options", "DENY"}, err: "contradict"},
		{name: "unknown option", inner: "OTHER", frame: []string{"X-Frame-Options", "ALLOW-FROM SELF"}},
		{name: "ancestor allowed in spite of the old header", inner: "OTHER", frame: []string{"X-Frame-Options", "DENY", "Content-Security-Policy", "frame-ancestors SELF"}},
		{name: "other ancestors", inner: "OTHER", frame: []string{"Content-Security-Policy", "default-src *; frame-ancestors 'self' https://example.com"}, err: "frame-ancestors 'self' https://example.com"},
		{name: "one of two policies", inner: "SELF", frame: []string{"Content-Security-Policy", "frame-ancestors *, frame-ancestors 'none'"}, err: "frame-ancestors 'none'"},
		{name: "only a report", inner: "SELF", frame: []string{"Content-Security-Policy-Report-Only", "frame-ancestors 'none'"}},
		{name: "page allows it", inner: "OTHER", page: []string{"Content-Security-Policy", "default-src 'none'; frame-src OTHER"}},
		{name: "page does not allow it", inner: "OTHER", page: []string{"Content-Security-Policy", "frame-src 'self'"}, err: "Content-Security-Policy of the page"},
		{name: "fallback", inner: "OTHER", page: []string{"Content-Security-Policy", "default-src 'self'"}, err: "Content-Security-Policy of the page"},
		{name: "meta", outer: `<meta http-equiv=content-security-policy content="child-src 'none'">`, inner: "SELF", err: "Content-Security-Policy of the page"},
		{name: "redirect", outer: "", inner: "SELF/away?", page: []string{"Content-Security-Policy", "frame-src 'self'"}, err: "Content-Security-Policy of the page"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			s := newSite(t)
			s.page("/", tt.outer+`<script>var loads = 0</script><iframe onload="loads++" src="`+tt.inner+`/inner"></iframe>`, tt.page...)
			s.page("/inner", "<h1>inner</h1>", tt.frame...)
			s.mux.HandleFunc("/away", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, s.other+"/inner", http.StatusFound) })
			p := s.open("/")
			f, err := p.Frame("iframe")
			if tt.err != "" {
				if err == nil || !strings.Contains(err.Error(), s.fill(tt.err)) {
					t.Fatalf("Frame: %v, want %q", err, s.fill(tt.err))
				}
			} else if err != nil {
				t.Fatal(err)
			} else {
				s.want(f, "document.querySelector('h1').textContent", "inner")
			}
			// As in browsers, the page is not told that the frame is empty.
			s.wait(p, "loads === 1")
		})
	}
}

func TestFrameSandbox(t *testing.T) {
	s := newSite(t)
	s.page("/", `<iframe id=a sandbox src="/inner"></iframe><iframe id=b sandbox="allow-scripts" src="/inner"></iframe>
<iframe id=c sandbox="allow-scripts allow-same-origin allow-forms" src="/inner"></iframe><script>
localStorage.setItem("k", "v"); document.cookie = "c=1";
var origins = []; addEventListener("message", (e) => origins.push(e.origin))</script>`)
	s.page("/inner", `<form action=/sent><button onclick="document.title = 'clicked'">x</button></form><script>
const attempt = (f) => { try { return f() } catch (e) { return e.name } };
document.title = [attempt(() => localStorage.getItem("k")), attempt(() => document.cookie), origin].join();
parent.postMessage(1, "*")</script>`)
	s.page("/sent", "sent")
	p := s.open("/")
	a, b, c := s.frame(p, "#a"), s.frame(p, "#b"), s.frame(p, "#c")
	s.want(a, "document.title", "")
	s.want(b, "document.title", "SecurityError,SecurityError,null")
	s.want(c, "document.title", "v,c=1,SELF")
	s.wait(p, "origins.length === 2")
	s.want(p, "origins.sort().join()", "SELF,null")
	for _, f := range []*damnbrowser.Page{a, b, c} {
		if err := f.Click("button"); err != nil {
			t.Fatal(err)
		}
	}
	s.wait(c, "location.pathname === '/sent'")
	s.want(a, "document.title + location.pathname", "/inner")
	s.want(b, "document.title + location.pathname", "clicked/inner")
}

func TestFrameCookies(t *testing.T) {
	s := newSite(t)
	s.page("/", `<iframe id=same src="/inner"></iframe><iframe id=other src="OTHER/inner"></iframe>`)
	sent := map[string]string{}
	s.mux.HandleFunc("/inner", func(w http.ResponseWriter, r *http.Request) {
		sent[strings.Split(r.Host, ":")[0]] = r.Header.Get("Cookie")
		w.Header().Set("Content-Type", "text/html")
		w.Header().Add("Set-Cookie", "new=1")
		w.Header().Add("Set-Cookie", "newnone=1; SameSite=None; Secure")
		fmt.Fprint(w, `<script>document.cookie = "js=1"; document.title = document.cookie; localStorage.setItem("seen", "1")</script>`)
	})
	s.browser.Jar = damnbrowser.NewCookieJar()
	s.browser.LocalStorage = damnbrowser.NewLocalStorage()
	s.page("/login", `<script>document.cookie = "lax=1"; document.cookie = "none=1; SameSite=None; Secure"</script>`)
	for _, origin := range []string{s.self, s.other} {
		p, err := s.browser.Open(t.Context(), origin+"/login")
		if err != nil {
			t.Fatal(err)
		}
		p.Close()
	}
	p := s.open("/")
	same, other := s.frame(p, "#same"), s.frame(p, "#other")
	if got := fmt.Sprint(sent); got != "map[127.0.0.1:lax=1; none=1 localhost:none=1]" {
		t.Errorf("sent %s", got)
	}
	s.want(same, "document.title", "lax=1; none=1; new=1; newnone=1; js=1")
	s.want(other, "document.title", "none=1; newnone=1")
	s.want(other, "localStorage.length", "1")
	if b, _ := s.browser.LocalStorage.MarshalJSON(); strings.Contains(string(b), "localhost") {
		t.Errorf("the storage of the frame of another site was mixed with its own: %s", b)
	}
}

func TestFrameLife(t *testing.T) {
	s := newSite(t)
	s.page("/", `<div id=root></div><script>
var loads = 0, got = [];
addEventListener("message", (e) => got.push(e.data));
function add(src) { const f = document.createElement("iframe"); f.onload = () => loads++; if (src) f.src = src; root().append(f); return f }
function root() { return document.querySelector("#root") }
</script>`)
	s.page("/one", `<a href="/two">two</a><script>parent.postMessage("one", "*")</script>`)
	s.page("/two", `<script>parent.postMessage("two", "*")</script>`)
	p := s.open("/")
	s.eval(p, `add("/one"); 0`)
	f := s.frame(p, "iframe")
	s.want(f, "location.href", "SELF/one")
	if err := f.Click("a"); err != nil {
		t.Fatal(err)
	}
	s.wait(f, "location.pathname === '/two'")
	s.wait(p, "loads === 2 && got.join() === 'one,two'")
	s.eval(f, "history.back()")
	s.wait(f, "location.pathname === '/one'")
	s.eval(p, `document.querySelector("iframe").src = "/two"`)
	s.wait(f, "location.pathname === '/two'")
	s.eval(p, `document.querySelector("iframe").contentWindow.location = "/one"`)
	s.wait(f, "location.pathname === '/one'")
	s.want(p, "[window.length, location.pathname].join()", "1,/")

	s.eval(p, `globalThis.old = document.querySelector("iframe").contentWindow; document.querySelector("iframe").remove()`)
	if err := p.WaitIdle(0, 0); err != nil {
		t.Fatal(err)
	}
	s.want(p, "[old.closed, window.length].join()", "true,0")
	if _, err := f.HTML(); err == nil || !strings.Contains(err.Error(), "no longer exists") {
		t.Errorf("HTML of a removed iframe: %v", err)
	}
	if err := f.Click("a"); err == nil || !strings.Contains(err.Error(), "no longer exists") {
		t.Errorf("Click in a removed iframe: %v", err)
	}
	if f.StatusCode() != 0 || f.Header() != nil {
		t.Error("a removed iframe has a response")
	}

	s.eval(p, `loads = 0; root().innerHTML = "<iframe srcdoc='<base href=/x/><p>hi</p><img src=a.png><script>document.title = [location, document.baseURI, origin].join()<\/script>'></iframe>"; add(); 0`)
	s.wait(p, "loads === 1")
	s.want(s.frame(p, "iframe"), "document.title", "about:srcdoc,SELF/x/,SELF")
}

func TestFrameTargets(t *testing.T) {
	s := newSite(t)
	s.page("/", `<a href=/a target=box>a</a><form method=post action=/posted target=box><input name=x value=1><button>x</button></form><iframe name=box></iframe>`)
	s.page("/a", `<h1>a</h1><a href=/top target=_top>top</a>`)
	s.page("/top", `<h1>top</h1>`)
	s.mux.HandleFunc("POST /posted", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<h1>%s</h1>`, r.FormValue("x"))
	})
	p := s.open("/")
	if err := p.Click("button"); err != nil {
		t.Fatal(err)
	}
	f := s.frame(p, "iframe")
	s.want(f, "document.querySelector('h1').textContent", "1")
	if err := p.Click("a"); err != nil {
		t.Fatal(err)
	}
	s.wait(f, "document.querySelector('h1').textContent === 'a'")
	s.want(p, "location.pathname", "/")
	if err := f.Click("a"); err != nil {
		t.Fatal(err)
	}
	s.wait(p, "location.pathname === '/top'")
	if _, err := f.Eval("1"); err == nil {
		t.Error("the iframe outlived its page")
	}
}

// An iframe of another site must not take the page away unless the user acts in it.
func TestFrameLeavesPage(t *testing.T) {
	s := newSite(t)
	s.page("/", `<iframe src=OTHER/inner></iframe>`)
	s.page("/strict", `<iframe sandbox="allow-scripts" src=/inner></iframe>`)
	s.page("/inner", `<script>top.location = "/gone"</script><button onclick="top.location.href = '/gone'">x</button>`)
	s.page("/gone", "gone")
	for _, tt := range []struct{ page, want string }{{"/", "/gone"}, {"/strict", "/strict"}} {
		p := s.open(tt.page)
		f := s.frame(p, "iframe")
		if err := p.WaitIdle(50*time.Millisecond, 0); err != nil {
			t.Fatal(err)
		}
		s.want(p, "location.pathname", tt.page)
		if err := f.Click("button"); err != nil {
			t.Fatal(err)
		}
		if err := p.WaitIdle(50*time.Millisecond, 0); err != nil {
			t.Fatal(err)
		}
		s.want(p, "location.pathname", tt.want)
	}
}

func TestFrameErrors(t *testing.T) {
	s := newSite(t)
	s.page("/", `<p>x</p><iframe id=empty></iframe><iframe id=self src=/></iframe><iframe id=data src="data:text/html,x"></iframe><iframe id=zip src=/zip></iframe><iframe id=slow src=/slow></iframe>`)
	s.mux.HandleFunc("/zip", func(w http.ResponseWriter, _ *http.Request) { w.Header().Set("Content-Type", "application/zip") })
	s.mux.HandleFunc("/slow", func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	p := s.open("/")
	fails := func(p *damnbrowser.Page, selector, want string) {
		t.Helper()
		if _, err := p.Frame(selector); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("Frame(%s): %v, want %q", selector, err, want)
		}
	}
	inner := s.frame(p, "#self")
	fails(inner, "#self", "contains itself")
	fails(p, "#zip", "not a document")
	// The others have to run out of time, or are known by now.
	damnbrowser.SetActionWait(t, 200*time.Millisecond)
	for selector, want := range map[string]string{
		"b": "no element matches", "p": "it is a p", "#empty": "is empty", "#data": "is empty", "#slow": "has not loaded",
	} {
		fails(p, selector, want)
	}
	if err := inner.Goto(s.self); err == nil {
		t.Error("Goto in an iframe succeeded")
	}
	inner.Close()
	s.want(inner, "1", "1")
	s.browser.LoadFrames = false
	if _, err := s.open("/").Frame("iframe"); err == nil || !strings.Contains(err.Error(), "LoadFrames") {
		t.Errorf("without LoadFrames: %v", err)
	}
}

func TestFrameLimit(t *testing.T) {
	s := newSite(t)
	s.page("/", `<script>for (let i = 0; i < 40; i++) document.body.append(document.createElement("iframe"))</script>`)
	p := s.open("/")
	s.want(p, "[...document.querySelectorAll('iframe')].filter((f) => f.contentWindow).length", "32")
}

func TestFrameMessageFlood(t *testing.T) {
	damnbrowser.SetMaxMessages(t, 1000)
	s := newSite(t)
	s.page("/", `<iframe src=/inner></iframe>`)
	s.page("/inner", `<script>var got = 0; addEventListener("message", () => got++)</script>`)
	p := s.open("/")
	f := s.frame(p, "iframe")
	for range 2 {
		s.eval(f, "got = 0")
		s.eval(p, `for (let i = 0; i < 20; i++) document.querySelector("iframe").contentWindow.postMessage("x".repeat(100), "*")`)
		s.wait(f, "got > 0")
		if err := p.WaitIdle(20*time.Millisecond, 0); err != nil {
			t.Fatal(err)
		}
		s.want(f, "got > 3 && got < 10", "true")
	}
	if !strings.Contains(s.log.String(), "too many wait") {
		t.Error("the lost messages were not reported")
	}
}

// Page code can change what the environment sends to Go, so Go has to check it.
func TestForgedNavigation(t *testing.T) {
	const forge = `<script>
		const stringify = JSON.stringify;
		window.forge = (fields, url) => {
			JSON.stringify = (v) => stringify(v && v.from ? { ...v, ...fields } : v);
			try { location.href = url; return "sent"; } catch { return "refused"; } finally { JSON.stringify = stringify; }
		};
	</script>`
	s := newSite(t)
	posts := 0
	s.page("/{$}", forge+`<iframe name="empty"></iframe><iframe id="boxed" sandbox="allow-scripts" src="/boxed"></iframe>`)
	s.page("/boxed", forge)
	s.mux.HandleFunc("POST /post", func(http.ResponseWriter, *http.Request) { posts++ })
	p := s.open("/")
	f := s.frame(p, "#boxed")

	s.want(p, `forge({ target: "empty", reload: true }, "/boxed")`, "refused")
	s.want(p, `forge({ target: "empty", delta: -1 }, "/boxed")`, "refused")
	s.want(f, `forge({ body: "a=1", contentType: "text/plain" }, "/post")`, "refused")
	if err := p.WaitIdle(50*time.Millisecond, 3*time.Second); err != nil {
		t.Fatal(err)
	}
	if posts != 0 {
		t.Errorf("the sandboxed iframe sent %d forms", posts)
	}
	s.want(f, `typeof __browser_boot`, "undefined")
}
