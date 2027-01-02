package damnbrowser_test

import (
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// counting notes whether a page closes the connections of others.
type counting struct {
	http.RoundTripper
	closed int
}

func (c *counting) CloseIdleConnections() { c.closed++ }

func TestTransport(t *testing.T) {
	mux := http.NewServeMux()
	html := func(pattern, body string) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, body)
		})
	}
	mux.HandleFunc("app.example.com/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "user", Value: "alice", Secure: true, HttpOnly: true})
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	html("app.example.com/", `<script src="https://cdn.example.net/app.js"></script><iframe src="https://widget.example.org/"></iframe>`)
	html("widget.example.org/", `<script>parent.postMessage(origin, "*")</script>`)
	mux.HandleFunc("cdn.example.net/app.js", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `var seen = [];
			addEventListener("message", (e) => seen.push(e.origin, e.data));
			fetch("/user").then((r) => r.text()).then((s) => seen.push(s));
			fetch("https://api.example.net/").then((r) => r.text()).then((s) => seen.push(s));`)
	})
	mux.HandleFunc("app.example.com/user", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.Header.Get("Cookie")) })
	mux.HandleFunc("api.example.net/", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "api") })

	c := &counting{RoundTripper: httptest.NewTestServer(t, mux).Client().Transport}
	p, err := (&damnbrowser.Browser{Transport: c, LoadFrames: true, Logger: slog.New(slog.NewTextHandler(t.Output(), nil))}).Open(t.Context(), "https://app.example.com/login")
	if err != nil {
		t.Fatal(err)
	}
	do(t, p.WaitIdle(20*time.Millisecond, 0))
	const want = "https://app.example.com/ api,https://widget.example.org,https://widget.example.org,user=alice"
	if got := eval(t, p, "location.href + ' ' + seen.map(String).sort().join()"); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	p.Close()
	if c.closed != 0 {
		t.Error("the page closed connections that are not its own")
	}
}

func TestCloseEndsConnections(t *testing.T) {
	var open atomic.Int32
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "<p>x</p>") }))
	s.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		switch state {
		case http.StateNew:
			open.Add(1)
		case http.StateClosed:
			open.Add(-1)
		}
	}
	s.Start()
	defer s.Close()
	p, err := (&damnbrowser.Browser{AllowPrivateNetwork: true}).Open(t.Context(), s.URL)
	if err != nil {
		t.Fatal(err)
	}
	if n := open.Load(); n != 1 {
		t.Errorf("%d connections are open, want 1", n)
	}
	p.Close()
	for end := time.Now().Add(5 * time.Second); open.Load() != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the connection is still open after Close")
		}
	}
}
