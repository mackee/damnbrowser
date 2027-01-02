package damnbrowser_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

func open(t *testing.T, b *damnbrowser.Browser, url string) *damnbrowser.Page {
	t.Helper()
	b.AllowPrivateNetwork = true
	p, err := b.Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

func eval(t *testing.T, p *damnbrowser.Page, src string) string {
	t.Helper()
	v, err := p.Eval(src)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func handle(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestUserAgent(t *testing.T) {
	for _, tt := range []struct{ set, want string }{
		{"", "Mozilla/5.0 (compatible; damnbrowser)"},
		{"custom/1.0", "custom/1.0"},
	} {
		var mu sync.Mutex
		sent := map[string]string{}
		url := handle(t, func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			sent[r.URL.Path] = r.UserAgent()
			if r.URL.Path == "/" {
				fmt.Fprint(w, `<script src=/script></script><script>
					fetch("/fetch"); const x = new XMLHttpRequest(); x.open("GET", "/xhr"); x.send();
					const s = document.createElement("script"); s.src = "/inserted"; document.head.append(s); import("/module")</script>`)
			}
		})
		p := open(t, &damnbrowser.Browser{UserAgent: tt.set}, url)
		if err := p.WaitIdle(200*time.Millisecond, 0); err != nil {
			t.Fatal(err)
		}
		if got := eval(t, p, "navigator.userAgent"); got != tt.want {
			t.Errorf("navigator.userAgent is %q, want %q", got, tt.want)
		}
		mu.Lock()
		for _, path := range []string{"/", "/script", "/fetch", "/xhr", "/inserted", "/module"} {
			if sent[path] != tt.want {
				t.Errorf("%s was requested as %q, want %q", path, sent[path], tt.want)
			}
		}
		mu.Unlock()
	}
}

func TestFinalURL(t *testing.T) {
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		if to := r.URL.Query().Get("to"); to != "" {
			http.Redirect(w, r, to, http.StatusFound)
			return
		}
		fmt.Fprint(w, "<p>page</p>")
	})
	for _, tt := range []struct{ open, want string }{
		{"/a?b=c#own", "/a?b=c#own"},
		{"/a?to=/b#own", "/b#own"},
		{"/a?to=/b%23new#own", "/b#new"},
		{"/a", "/a"},
		{`/a#/\b|{c}^%5C`, `/a#/\b|{c}^%5C`},
		{"/a#b c", "/a#b%20c"},
	} {
		if got := eval(t, open(t, &damnbrowser.Browser{}, url+tt.open), "location.href"); got != url+tt.want {
			t.Errorf("open %s: location is %s, want %s", tt.open, got, tt.want)
		}
	}
}

// Angular sanitizes HTML with documents like the first one.
func TestDOMParser(t *testing.T) {
	p := open(t, &damnbrowser.Browser{}, handle(t, func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "<p>page</p>") }))
	for source, want := range map[string]string{
		"<body><remove></remove><p>a</p>": "<html><head></head><body><remove></remove><p>a</p></body></html>",
		"a<td>b":                          "<html><head></head><body>ab</body></html>",
		"":                                "<html><head></head><body></body></html>",
		"<title>t</title><noscript><p>n</noscript>": "<html><head><title>t</title><noscript></noscript></head><body><p>n</p></body></html>",
		"a\x00b": "<html><head></head><body>a\ufffdb</body></html>",
	} {
		got := eval(t, p, fmt.Sprintf("new DOMParser().parseFromString(%+q, 'text/html').documentElement.outerHTML", source))
		if got != want {
			t.Errorf("%q is parsed as %s, want %s", source, got, want)
		}
	}
	if got := eval(t, p, `new DOMParser().parseFromString("<a><b/></a>", "text/xml").documentElement.localName + document.body.textContent`); got != "apage" {
		t.Error(got)
	}
}

func TestCharset(t *testing.T) {
	sjis := "\x83\x65\x83\x58\x83\x67"
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/header" {
			w.Header().Set("Content-Type", "text/html; charset=Shift_JIS")
		} else {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, "<meta charset=shift_jis>")
		}
		fmt.Fprintf(w, "<p>%s</p>", sjis)
	})
	for _, path := range []string{"/header", "/meta"} {
		if got := eval(t, open(t, &damnbrowser.Browser{}, url+path), `document.querySelector("p").textContent`); got != "テスト" {
			t.Errorf("%s: got %q", path, got)
		}
	}
}

func TestFailingScripts(t *testing.T) {
	var log bytes.Buffer
	page := `<script>window.ran = []; ran.push("a"); throw new Error("inline failed")</script>
		<script src=/missing.js></script>
		<script type=module>ran.push("module"); throw new Error("module failed")</script>
		<script src=/late.js defer></script>
		<script>ran.push("b"); console.log("said " + ran.length)</script>
		<script>addEventListener("load", () => ran.push("load"))</script>`
	b := &damnbrowser.Browser{Logger: slog.New(slog.NewTextHandler(&log, nil))}
	p := open(t, b, serve(t, page, map[string]string{"/late.js": `ran.push("late")`})+"/page")
	if err := p.WaitIdle(50*time.Millisecond, 0); err != nil {
		t.Fatal(err)
	}
	if got := eval(t, p, "ran.join()"); got != "a,b,module,late,load" {
		t.Errorf("scripts ran as %s", got)
	}
	for _, want := range []string{"inline failed", "404", "/missing.js", "module failed", "said 2"} {
		if !strings.Contains(log.String(), want) {
			t.Errorf("the log lacks %q:\n%s", want, log.String())
		}
	}
}

func TestOpenErrors(t *testing.T) {
	b := &damnbrowser.Browser{AllowPrivateNetwork: true}
	for _, url := range []string{"http://127.0.0.1:1/", "://", "file:///etc/hosts"} {
		if _, err := b.Open(t.Context(), url); err == nil || !strings.HasPrefix(err.Error(), "damnbrowser: open "+url) {
			t.Errorf("open %s: got error %v", url, err)
		}
	}
}

func TestCancelStopsPage(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	b := &damnbrowser.Browser{AllowPrivateNetwork: true}
	p, err := b.Open(ctx, serve(t, "<p>x</p>", nil)+"/page")
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	time.AfterFunc(50*time.Millisecond, cancel)
	start := time.Now()
	if _, err := p.WaitFor("false", 0); err == nil || !errors.Is(ctx.Err(), context.Canceled) {
		t.Errorf("got error %v after cancel", err)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("cancel took %v", took)
	}
}

func TestWaitFor(t *testing.T) {
	p := open(t, &damnbrowser.Browser{}, serve(t, `<script>setTimeout(() => { window.done = "yes" }, 100)</script>`, nil)+"/page")
	if ok, err := p.WaitFor("window.done", 20*time.Millisecond); ok || err != nil {
		t.Errorf("before: got %v, %v", ok, err)
	}
	if ok, err := p.WaitFor("window.done // comment", 0); !ok || err != nil {
		t.Errorf("after: got %v, %v", ok, err)
	}
	if ok, err := p.WaitFor("missing.property", 0); ok || err == nil {
		t.Errorf("throwing expression: got %v, %v", ok, err)
	}
}

func TestWaitIdleWaitsForChanges(t *testing.T) {
	page := `<p></p><script>let n = 0; const id = setInterval(() => { document.querySelector("p").textContent = ++n; if (n === 10) clearInterval(id) }, 100)</script>`
	p := open(t, &damnbrowser.Browser{}, serve(t, page, nil)+"/page")
	if err := p.WaitIdle(500*time.Millisecond, 0); err != nil {
		t.Fatal(err)
	}
	if got := eval(t, p, `document.querySelector("p").textContent`); got != "10" {
		t.Errorf("returned at change %s of 10", got)
	}
}

func TestWaitIdleWaitsForRequests(t *testing.T) {
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			time.Sleep(600 * time.Millisecond)
			fmt.Fprint(w, "slow")
			return
		}
		fmt.Fprint(w, `<p></p><script>fetch("/slow").then(r => r.text()).then(t => { document.querySelector("p").textContent = t })</script>`)
	})
	p := open(t, &damnbrowser.Browser{}, url)
	start := time.Now()
	if err := p.WaitIdle(100*time.Millisecond, 0); err != nil {
		t.Fatal(err)
	}
	if got := eval(t, p, `document.querySelector("p").textContent`); got != "slow" {
		t.Errorf("returned before the response: %q", got)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("took %v", took)
	}
	start = time.Now()
	if err := p.WaitIdle(400*time.Millisecond, 0); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took < 400*time.Millisecond || took > 3*time.Second {
		t.Errorf("an idle page took %v with 400ms of quiet", took)
	}
}

func TestEmptyPage(t *testing.T) {
	p := open(t, &damnbrowser.Browser{}, handle(t, func(http.ResponseWriter, *http.Request) {}))
	if got, want := eval(t, p, "document.documentElement.outerHTML"), "<html><head></head><body></body></html>"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestResponse(t *testing.T) {
	url := handle(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			w.Header().Set("X-Hop", "first")
			http.Redirect(w, r, "/limited", http.StatusFound)
		case "/limited":
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
			fmt.Fprint(w, "<p>limited</p><script src=/script.js></script>")
		case "/script.js":
			w.WriteHeader(http.StatusNotFound)
		}
	})
	for _, tt := range []struct {
		path, retry string
		status      int
	}{{"/", "", 200}, {"/limited", "60", 429}, {"/redirect", "60", 429}} {
		p := open(t, &damnbrowser.Browser{}, url+tt.path)
		if got := p.StatusCode(); got != tt.status {
			t.Errorf("%s: status is %d, want %d", tt.path, got, tt.status)
		}
		if got := p.Header().Get("Retry-After"); got != tt.retry {
			t.Errorf("%s: Retry-After is %q, want %q", tt.path, got, tt.retry)
		}
		if got := p.Header().Get("X-Hop"); got != "" {
			t.Errorf("%s: has the header of the redirect", tt.path)
		}
	}
	if got := eval(t, open(t, &damnbrowser.Browser{}, url+"/limited"), "document.querySelector('p').textContent"); got != "limited" {
		t.Errorf("the error page shows %q", got)
	}
}

func TestSnapshot(t *testing.T) {
	url := handle(t, func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `<!DOCTYPE html><title>t</title><link rel="stylesheet" href="a.css"><style></style><input><div></div><p></p>
			<script>
				const sheets = document.styleSheets;
				document.querySelector("style").sheet.insertRule("p{color:red}");
				document.querySelector("input").value = "milk";
				document.querySelector("div").attachShadow({ mode: "open" }).innerHTML = "<b>shadow</b>";
				document.querySelector("p").textContent = "a\0b, " + sheets.length + " sheets from " + sheets[0].href;
			</script>`)
	})
	p := open(t, &damnbrowser.Browser{}, url+"/dir/")
	got, err := p.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	want := `<!DOCTYPE html><html><head><base href="URL/dir/"><title>t</title><link rel="stylesheet" href="a.css"><style>p { color: red; }</style></head>` +
		`<body><input value="milk"><div><template shadowrootmode="open"><b>shadow</b></template></div><p>a` + "\uFFFD" + `b, 2 sheets from URL/dir/a.css</p>` + "\n\t\t\t" + `<script></script></body></html>`
	if want = strings.ReplaceAll(want, "URL", url); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	html, err := p.HTML()
	if err != nil || !strings.HasSuffix(html, "</html>") {
		t.Errorf("HTML is cut off: %q, %v", html, err)
	}
}
