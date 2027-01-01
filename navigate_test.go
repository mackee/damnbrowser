package damnbrowser_test

import (
	"bytes"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

const quiet = 50 * time.Millisecond

func page(w http.ResponseWriter, format string, args ...any) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprintf(w, format, args...)
}

func want(t *testing.T, p *damnbrowser.Page, src, want string) {
	t.Helper()
	if got := eval(t, p, src); got != want {
		t.Errorf("%s is %q, want %q", src, got, want)
	}
}

// The usual login: a form without a script, a cookie, a redirect, and a page
// that asks an API who is there.
func TestLogin(t *testing.T) {
	t.Parallel()
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		session, _ := r.Cookie("session")
		switch r.URL.Path {
		case "/login":
			if r.Method == http.MethodPost {
				if r.FormValue("user") != "me" || r.FormValue("password") != "a&b" || r.FormValue("csrf") != "t" ||
					r.Header.Get("Origin") != "http://"+r.Host || r.Header.Get("Referer") != "http://"+r.Host+"/login" {
					http.Error(w, "refused", http.StatusForbidden)
					return
				}
				http.SetCookie(w, &http.Cookie{Name: "session", Value: "s1", Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
				http.SetCookie(w, &http.Cookie{Name: "theme", Value: "dark", Path: "/"})
				http.Redirect(w, r, "/home", http.StatusSeeOther)
				return
			}
			page(w, `<form method=post><input name=user><input name=password type=password><input type=hidden name=csrf value=t><button>Log in</button></form>`)
		case "/home":
			page(w, `<title>home</title><p></p><script src=/app.js></script>`)
		case "/app.js":
			if session == nil {
				http.Error(w, "", http.StatusUnauthorized)
				return
			}
			fmt.Fprint(w, `fetch("/me").then((r) => r.text()).then((t) => { document.querySelector("p").textContent = t })`)
		case "/me":
			if session == nil {
				http.Error(w, "nobody", http.StatusUnauthorized)
				return
			}
			fmt.Fprint(w, "user of "+session.Value)
		}
	})
	p := open(t, &damnbrowser.Browser{}, url+"/login")
	do(t, p.Fill("[name=user]", "me"))
	do(t, p.Fill("[name=password]", "a&b"))
	do(t, p.Click("button"))
	do(t, p.WaitIdle(quiet, 0))
	want(t, p, "document.querySelector('p').textContent", "user of s1")
	want(t, p, "location.href", url+"/home")
	want(t, p, "document.cookie", "theme=dark")
	want(t, p, "document.referrer", url+"/login")
	want(t, p, "history.length", "2")
}

func TestFormEncodings(t *testing.T) {
	t.Parallel()
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			page(w, `<form method=post enctype="%s"><input name='q"' value="é&1"><textarea name=t>a
b</textarea><button>x</button></form>`, r.URL.Query().Get("type"))
			return
		}
		kind, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
		if kind == "text/plain" {
			b, _ := io.ReadAll(r.Body)
			page(w, "<p>%s %q", kind, b)
			return
		}
		_ = r.ParseMultipartForm(1 << 20)
		page(w, "<p>%s %q %q", kind, r.FormValue(`q"`)+r.FormValue("q%22"), r.FormValue("t"))
	})
	for kind, result := range map[string]string{
		"":                    `application/x-www-form-urlencoded "é&1" "a\r\nb"`,
		"multipart/form-data": `multipart/form-data "é&1" "a\r\nb"`,
		"text/plain":          `text/plain "q\"=é&1\r\nt=a\r\nb\r\n"`,
	} {
		p := open(t, &damnbrowser.Browser{}, url+"/?type="+kind)
		do(t, p.Click("button"))
		do(t, p.WaitIdle(quiet, 0))
		want(t, p, "document.querySelector('p').textContent", result)
	}
}

func TestNavigation(t *testing.T) {
	t.Parallel()
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/none":
			w.WriteHeader(http.StatusNoContent)
			return
		case "/file":
			w.Header().Set("Content-Disposition", "attachment; filename=a.txt")
		case "/image":
			w.Header().Set("Content-Type", "image/png")
		case "/missing":
			w.WriteHeader(http.StatusNotFound)
		}
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "text/html")
		}
		fmt.Fprintf(w, `<title>%s</title><a id=a href=/a>a</a><script>
			localStorage.n = Number(localStorage.n ?? 0) + 1;
			sessionStorage.last = location.pathname;
			addEventListener("pagehide", () => { localStorage.left = location.pathname; });</script>`, r.URL.Path)
	})
	p := open(t, &damnbrowser.Browser{}, url+"/")
	idle := func() { t.Helper(); do(t, p.WaitIdle(quiet, 0)) }
	run := func(src string) { t.Helper(); eval(t, p, src+";0"); idle() }
	do(t, p.Click("#a"))
	idle()
	want(t, p, "[document.title, localStorage.n, sessionStorage.last, localStorage.left, history.length].join()", "/a,2,/a,/,2")
	run(`history.pushState({ x: 1 }, "", "/a2"); history.pushState(null, "", "/a3"); location.href = "/b?q#f"`)
	want(t, p, "[document.title, location.href, history.length].join()", "/b,"+url+"/b?q#f,5")
	// Going back loads the document again and gives it its state.
	run("history.go(-2)")
	want(t, p, "[document.title, location.pathname, history.state.x, history.length].join()", "/a2,/a2,1,5")
	run("history.back()")
	want(t, p, "[document.title, location.pathname].join()", "/a2,/a")
	run("history.go(3)")
	want(t, p, "document.title", "/b")
	run("history.go(-4)")
	want(t, p, "[document.title, history.length].join()", "/,5")
	run("history.go(9)")
	run("history.forward()")
	want(t, p, "document.title", "/a")
	run(`location.replace("/c")`)
	want(t, p, "[document.title, history.length].join()", "/c,2")
	n := eval(t, p, "localStorage.n")
	run("location.reload()")
	if got := eval(t, p, "localStorage.n"); got == n {
		t.Error("reload did not load the document again")
	}
	want(t, p, "[document.title, history.length].join()", "/c,2")
	for _, path := range []string{"/none", "/file", "/image"} {
		run(fmt.Sprintf("location.href = %q", path))
		want(t, p, "[document.title, location.pathname].join()", "/c,/c")
	}
	run(`location.href = "/missing"`)
	if got := p.StatusCode(); got != http.StatusNotFound {
		t.Errorf("the status is %d", got)
	}
	do(t, p.Goto(url+"/typed"))
	want(t, p, "[document.title, document.referrer, history.length].join()", "/typed,,4")
	if err := p.Goto("http://127.0.0.1:1/"); err == nil || !strings.HasPrefix(err.Error(), "damnbrowser: go to http://127.0.0.1:1/: ") {
		t.Errorf("got error %v", err)
	}
	want(t, p, "document.title", "/typed")
}

// What a page does while it loads happens within Open.
func TestNavigationWhileLoading(t *testing.T) {
	t.Parallel()
	var log bytes.Buffer
	var loads int
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/script":
			page(w, `<script>location.href = "/end"</script><script>location.href = "/wrong"</script>`)
		case "/refresh":
			page(w, `<noscript><meta http-equiv=refresh content="0;url=/wrong"></noscript><meta http-equiv=Refresh content="0; URL='/end'">`)
		case "/file":
			page(w, `<script>location.href = "/none"</script><title>stayed</title><script>document.title += "!"</script>`)
		case "/none":
			w.WriteHeader(http.StatusNoContent)
		case "/loop":
			loads++
			page(w, `<script>location.reload()</script><script>document.title = "stayed"</script>`)
		default:
			page(w, `<title>%s</title>`, r.URL.Path)
		}
	})
	b := &damnbrowser.Browser{Logger: slog.New(slog.NewTextHandler(&log, nil))}
	for path, title := range map[string]string{"/script": "/end", "/refresh": "/end", "/file": "stayed!", "/loop": "stayed"} {
		p := open(t, b, url+path)
		do(t, p.WaitIdle(quiet, 0))
		want(t, p, "document.title", title)
		want(t, p, "history.length", "1")
	}
	if loads > 25 {
		t.Errorf("a page that reloads itself was loaded %d times", loads)
	}
	if !strings.Contains(log.String(), "without end") {
		t.Error("the log does not tell about the loop")
	}
}

func TestNavigationErrors(t *testing.T) {
	t.Parallel()
	url := handle(t, func(w http.ResponseWriter, _ *http.Request) {
		page(w, `<title>here</title><form action="http://127.0.0.1:1/x"><input name=p value=secret><button>x</button></form>`)
	})
	p := open(t, &damnbrowser.Browser{}, url)
	do(t, p.Click("button"))
	err := p.WaitIdle(quiet, 0)
	if err == nil || !strings.Contains(err.Error(), "load http://127.0.0.1:1/x: ") || strings.Contains(err.Error(), "secret") {
		t.Errorf("got error %v", err)
	}
	do(t, p.WaitIdle(quiet, 0))
	want(t, p, "document.title", "here")
}

// 127.0.0.1 and localhost are different sites, and two ports are different
// origins of the same site.
func TestCookiesStayWithTheirSite(t *testing.T) {
	t.Parallel()
	var got string
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/set":
			for _, c := range []string{"none=1; SameSite=None; Secure", "lax=1; SameSite=Lax", "strict=1; SameSite=Strict", "plain=1", "hidden=1; HttpOnly"} {
				w.Header().Add("Set-Cookie", c)
			}
		case "/redirect":
			http.Redirect(w, r, r.URL.Query().Get("to"), http.StatusFound)
			return
		case "/open":
			w.Header().Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
			w.Header().Set("Access-Control-Allow-Credentials", "true")
		}
		got = r.Header.Get("Cookie")
		page(w, "<p>%s</p>", got)
	})
	a, other := httptest.NewServer(h), httptest.NewServer(h)
	t.Cleanup(a.Close)
	t.Cleanup(other.Close)
	local := strings.Replace(a.URL, "127.0.0.1", "localhost", 1)
	const all = "none=1; lax=1; strict=1; plain=1; hidden=1"

	p := open(t, &damnbrowser.Browser{AllowPrivateNetwork: true}, local+"/set")
	want(t, p, "document.cookie", "none=1; lax=1; strict=1; plain=1")
	eval(t, p, `document.cookie = "hidden=2"; document.cookie = "own=1; HttpOnly"; 0`)
	fetch := func(url, options string) string {
		t.Helper()
		got = "not sent"
		eval(t, p, fmt.Sprintf(`globalThis.result = ""; fetch(%q, %s).then((r) => r.text()).then(() => { result = "ok" }, () => { result = "failed" }); 0`, url, options))
		if ok, err := p.WaitFor("result", 0); !ok || err != nil {
			t.Fatal(ok, err)
		}
		return eval(t, p, "result") + " " + got
	}
	same := strings.Replace(other.URL, "127.0.0.1", "localhost", 1)
	for _, tt := range []struct{ url, options, want string }{
		{local + "/x", "{}", "ok " + all},
		{local + "/x", `{ credentials: "omit" }`, "ok "},
		{same + "/x", "{}", "ok "},
		{same + "/open", `{ credentials: "include" }`, "ok " + all},
		{same + "/x", `{ credentials: "include" }`, "failed " + all},
		{local + "/redirect?to=" + a.URL + "/x", `{ credentials: "include" }`, "ok "},
	} {
		if r := fetch(tt.url, tt.options); r != tt.want {
			t.Errorf("fetch %s %s: got %q, want %q", tt.url, tt.options, r, tt.want)
		}
	}
	// The page can read the source of scripts, so other origins get no cookies.
	got = "not sent"
	eval(t, p, fmt.Sprintf(`document.head.append(Object.assign(document.createElement("script"), { src: %q })); 0`, same+"/x"))
	do(t, p.WaitIdle(quiet, 0))
	if got != "" {
		t.Errorf("a script of another origin is loaded with %q", got)
	}
	// A page of another site gets nothing, but can send the user there.
	do(t, p.Goto(a.URL+"/x"))
	if got != "" {
		t.Errorf("another site gets %q", got)
	}
	for _, options := range []string{"{}", `{ credentials: "include" }`} {
		if r := fetch(local+"/open", options); r != "ok " {
			t.Errorf("fetch from another site %s: got %q", options, r)
		}
	}
	fetch(local+"/set?", `{ credentials: "include" }`)
	eval(t, p, fmt.Sprintf("location.href = %q", local+"/x"))
	do(t, p.WaitIdle(quiet, 0))
	if want := "none=1; lax=1; plain=1; hidden=1"; got != want {
		t.Errorf("a link from another site sends %q, want %q", got, want)
	}
	do(t, p.Goto(a.URL+"/x"))
	eval(t, p, fmt.Sprintf(`document.body.innerHTML = "<form method=post action='%s/x'></form>"; document.forms[0].submit(); 0`, local))
	do(t, p.WaitIdle(quiet, 0))
	if want := "none=1"; got != want {
		t.Errorf("a form from another site sends %q, want %q", got, want)
	}
	do(t, p.Goto(local+"/x"))
	if got != all {
		t.Errorf("the user sends %q, want %q", got, all)
	}
}

// The page must not get at the functions that the package gives to its
// environment.
func TestPageCannotReachTheHost(t *testing.T) {
	t.Parallel()
	p := open(t, &damnbrowser.Browser{}, serve(t, "<p>x</p>", nil)+"/page")
	want(t, p, `Object.getOwnPropertyNames(globalThis).filter((n) => /^__browser_/.test(n) && n !== "__browser_boot" && n !== "__browser_heartbeat").join()`, "")
}

func TestFetch(t *testing.T) {
	t.Parallel()
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/echo":
			b, _ := io.ReadAll(r.Body)
			w.Header().Add("X-A", "1")
			w.Header().Add("Set-Cookie", "a=1")
			w.WriteHeader(http.StatusCreated)
			fmt.Fprintf(w, "%s %s %s", r.Method, r.Header.Get("Content-Type"), b)
		case "/redirect":
			http.Redirect(w, r, "/echo", http.StatusFound)
		case "/none":
			w.WriteHeader(http.StatusNoContent)
		case "/big":
			w.Write(bytes.Repeat([]byte("x"), 1<<20))
		case "/slow":
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		default:
			page(w, "<p>")
		}
	})
	p := open(t, &damnbrowser.Browser{}, url)
	for _, tt := range []struct{ src, want string }{
		{`fetch("/echo", { method: "POST", body: new URLSearchParams({ a: "b" }) }).then(async (r) => [r instanceof Response, r.status, r.ok, r.url, r.redirected, r.headers.get("x-a"), r.headers.get("set-cookie"), await r.text()].join())`,
			"true,201,true," + url + "/echo,false,1,,POST application/x-www-form-urlencoded;charset=UTF-8 a=b"},
		{`fetch(new Request(location.origin + "/redirect")).then(async (r) => [r.url, r.redirected, await r.text()].join())`, url + "/echo,true,GET  "},
		{`fetch("/redirect", { redirect: "manual" }).then((r) => r.status)`, "302"},
		{`fetch("/redirect", { redirect: "error" }).catch((e) => e.name)`, "TypeError"},
		{`fetch("http://127.0.0.1:1/").catch((e) => e.name)`, "TypeError"},
		{`fetch("/none").then(async (r) => r.status + await r.text())`, "204"},
		{`fetch("/big").then((r) => r.arrayBuffer()).then((b) => b.byteLength)`, "1048576"},
		{`fetch("/slow", { signal: AbortSignal.timeout(50) }).then((r) => r.text()).then(() => "ok", (e) => "aborted")`, "aborted"},
		{`(async () => { const c = new AbortController(); const f = fetch("/slow", { signal: c.signal }); c.abort(); return f.catch((e) => e.name); })()`, "AbortError"},
	} {
		eval(t, p, "globalThis.result = undefined; Promise.resolve("+tt.src+").then((v) => { result = [String(v)] }, (e) => { result = ['failed ' + e] }); 0")
		if ok, err := p.WaitFor("result", 5*time.Second); !ok || err != nil {
			t.Errorf("%s: no result, %v", tt.src, err)
			continue
		}
		if got := eval(t, p, "result[0]"); got != tt.want {
			t.Errorf("%s: got %q, want %q", tt.src, got, tt.want)
		}
	}
}

// pushState removes the later documents from the history while the page is on
// its way to one of them.
func TestHistoryEntryGone(t *testing.T) {
	s := newSite(t)
	s.page("/a", `<title>a</title>`)
	s.page("/b", `<title>b</title>`)
	p := s.open("/a")
	s.eval(p, `void (location.href = "/b")`)
	s.wait(p, `document.title === "b"`)
	s.eval(p, `history.back()`)
	s.wait(p, `document.title === "a"`)
	s.eval(p, `history.forward(); history.pushState(null, "", "#new")`)
	s.wait(p, `document.title === "a" && location.hash === "#new"`)
	s.want(p, `history.length`, "2")
	s.eval(p, `history.back()`)
	s.wait(p, `document.title === "a" && location.hash === ""`)
}
