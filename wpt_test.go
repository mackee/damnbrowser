package damnbrowser_test

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
)

// TestWPT runs Web Platform Tests, the suite that browser vendors share.
//
//	testdata/wpt/fetch.sh             # once
//	go test -run TestWPT              # compare with expectations.json
//	WPT_UPDATE=1 go test -run TestWPT # record the current results
//	WPT_FILTER=dom/lists go test -run TestWPT -v
//
// A subtest that stops passing fails the run, and so does one that starts to
// pass without being listed in expectations.json. Files that time out are listed
// as such and run only when updating.
const (
	wptSuite        = "testdata/wpt/suite"
	wptExpectations = "testdata/wpt/expectations.json"
	// Expected results must not depend on the speed of the machine, so files
	// that are known to finish get far more time than they need.
	wptTimeout = 60 * time.Second
	// Updating runs the files that never finish too, and does not wait long.
	wptUpdateTimeout = 6 * time.Second
	wptParallel      = 6
)

var wptDirs = []string{
	"dom", "webstorage", "xhr", "domparsing", "custom-elements", "html/dom",
	"html/webappapis/timers", "html/webappapis/animation-frames", "html/webappapis/microtask-queuing",
	"html/browsers/history", "html/semantics/scripting-1/the-script-element", "html/semantics/forms",
	"html/interaction/focus", "uievents",
}

// wptNeedsMore matches files that need several browsing contexts, a WebDriver,
// WPT's own Python server, or rendering to compare.
var wptNeedsMore = regexp.MustCompile(`testdriver|<iframe|createElement\(['"]iframe|window\.open|\.py\b|\.sub\.|\{\{|rel=['"]?(mis)?match|get-host-info`)

// wptBulk matches files that try every attribute with every kind of value. They
// have some 60,000 subtests, which would drown the others.
var wptBulk = regexp.MustCompile(`^html/dom/reflection-`)

// wptFlaky lists files whose results depend on the speed of the machine.
var wptFlaky = map[string]bool{
	"html/webappapis/timers/timer-nesting-not-inherited-in-microtask.html": true,
}

var wptHarness = regexp.MustCompile(`/resources/testharness\.js`)

// wptResult is what one file is expected to do. Pass lists the subtests that
// pass and Fail counts the others. Status is set when the file as a whole does
// not complete.
type wptResult struct {
	Pass   []string `json:"pass,omitempty"`
	Fail   int      `json:"fail,omitempty"`
	Status string   `json:"status,omitempty"`
}

func TestWPT(t *testing.T) {
	if _, err := os.Stat(filepath.Join(wptSuite, "resources/testharness.js")); err != nil {
		t.Skip("run testdata/wpt/fetch.sh to download Web Platform Tests")
	}
	if testing.Short() {
		t.Skip("slow")
	}
	update := os.Getenv("WPT_UPDATE") != ""
	filter := os.Getenv("WPT_FILTER")
	timeout := wptTimeout
	if update {
		timeout = wptUpdateTimeout
	}
	want := map[string]wptResult{}
	if b, err := os.ReadFile(wptExpectations); err == nil {
		if err := json.Unmarshal(b, &want); err != nil {
			t.Fatal(err)
		}
	} else if !update {
		t.Fatal(err)
	}
	files := wptFiles(t)
	srv := httptest.NewServer(http.HandlerFunc(serveWPT))
	defer srv.Close()

	var (
		mu    sync.Mutex
		wg    sync.WaitGroup
		got   = map[string]wptResult{}
		slots = make(chan struct{}, wptParallel)
	)
	for _, file := range files {
		if !strings.HasPrefix(file, filter) || !update && want[file].Status == "TIMEOUT" {
			continue
		}
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			res := runWPT(t.Context(), srv.URL+"/"+file, timeout)
			mu.Lock()
			defer mu.Unlock()
			got[file] = res
		})
	}
	wg.Wait()

	pass, total := 0, 0
	for _, file := range slices.Sorted(maps.Keys(got)) {
		res := got[file]
		pass += len(res.Pass)
		total += len(res.Pass) + res.Fail
		if update {
			want[file] = res
			continue
		}
		for _, d := range wptDiff(want[file], res) {
			t.Errorf("%s: %s", file, d)
		}
	}
	t.Logf("%d of %d subtests pass in %d files", pass, total, len(got))
	if update {
		known := map[string]bool{}
		for _, file := range files {
			known[file] = true
		}
		maps.DeleteFunc(want, func(file string, _ wptResult) bool { return !known[file] })
		b, err := json.MarshalIndent(want, "", "\t")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(wptExpectations, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func wptDiff(want, got wptResult) []string {
	var out []string
	if want.Status != got.Status {
		out = append(out, fmt.Sprintf("status %q, want %q", got.Status, want.Status))
	}
	for _, name := range want.Pass {
		if !slices.Contains(got.Pass, name) {
			out = append(out, "regressed: "+name)
		}
	}
	for _, name := range got.Pass {
		if !slices.Contains(want.Pass, name) {
			out = append(out, "passes now, update the expectations: "+name)
		}
	}
	// Names can repeat, so equal sets may still differ in number.
	if len(out) == 0 && (len(want.Pass) != len(got.Pass) || want.Fail != got.Fail) {
		out = append(out, fmt.Sprintf("%d subtests pass and %d fail, want %d and %d", len(got.Pass), got.Fail, len(want.Pass), want.Fail))
	}
	return out
}

func wptFiles(t *testing.T) []string {
	t.Helper()
	var files []string
	for _, dir := range wptDirs {
		err := filepath.WalkDir(filepath.Join(wptSuite, dir), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			name := d.Name()
			if d.IsDir() {
				if name == "support" || name == "resources" || name == "tentative" {
					return fs.SkipDir
				}
				return nil
			}
			script := strings.HasSuffix(name, ".any.js") || strings.HasSuffix(name, ".window.js")
			if !script && !strings.HasSuffix(name, ".html") || strings.Contains(name, "tentative") || strings.Contains(name, "manual") || strings.Contains(name, ".sub.") {
				return nil
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			if wptNeedsMore.Match(b) || !script && !wptHarness.Match(b) {
				return nil
			}
			rel, err := filepath.Rel(wptSuite, p)
			if err != nil {
				return err
			}
			rel = filepath.ToSlash(rel)
			if script {
				rel = strings.TrimSuffix(rel, ".js") + ".html"
			}
			if !wptFlaky[rel] && !wptBulk.MatchString(rel) {
				files = append(files, rel)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return files
}

const wptReport = `
setup({ output: false, explicit_timeout: true });
add_completion_callback((tests, status) => {
	globalThis.__wpt = JSON.stringify({ status: status.status, message: String(status.message), tests: tests.map((t) => ({ name: t.name, status: t.status })) });
});`

var wptMetaScript = regexp.MustCompile(`(?m)^// META: script=(.+)$`)

// serveWPT serves the suite, with the pages that WPT generates for .any.js and
// .window.js files.
func serveWPT(w http.ResponseWriter, r *http.Request) {
	name := path.Clean(r.URL.Path)
	if name == "/resources/testharnessreport.js" {
		w.Header().Set("Content-Type", "text/javascript")
		fmt.Fprint(w, wptReport)
		return
	}
	file := filepath.Join(wptSuite, filepath.FromSlash(name))
	if base, ok := strings.CutSuffix(name, ".html"); ok && (strings.HasSuffix(base, ".any") || strings.HasSuffix(base, ".window")) {
		src, err := os.ReadFile(filepath.Join(wptSuite, filepath.FromSlash(base)+".js"))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, `<!doctype html><meta charset=utf-8><script>self.GLOBAL = { isWindow: () => true, isWorker: () => false, isShadowRealm: () => false };</script><script src=/resources/testharness.js></script><script src=/resources/testharnessreport.js></script>`)
		for _, m := range wptMetaScript.FindAllSubmatch(src, -1) {
			fmt.Fprintf(w, `<script src="%s"></script>`, html.EscapeString(strings.TrimSpace(string(m[1]))))
		}
		fmt.Fprintf(w, `<div id=log></div><script src="%s.js"></script>`, html.EscapeString(base))
		return
	}
	http.ServeFile(w, r, file)
}

func runWPT(ctx context.Context, url string, timeout time.Duration) wptResult {
	ctx, cancel := context.WithTimeout(ctx, 3*timeout)
	defer cancel()
	b := &damnbrowser.Browser{AllowPrivateNetwork: true}
	p, err := b.Open(ctx, url)
	if err != nil {
		if ctx.Err() != nil {
			return wptResult{Status: "TIMEOUT"}
		}
		return wptResult{Status: "CRASH"}
	}
	defer p.Close()
	ok, err := p.WaitFor("globalThis.__wpt", timeout)
	if !ok || err != nil {
		return wptResult{Status: "TIMEOUT"}
	}
	raw, err := p.Eval("__wpt")
	if err != nil {
		return wptResult{Status: "CRASH"}
	}
	var out struct {
		Status int
		Tests  []struct {
			Name   string
			Status int
		}
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return wptResult{Status: "CRASH"}
	}
	res := wptResult{Status: map[int]string{0: "", 1: "ERROR", 2: "TIMEOUT", 3: "PRECONDITION_FAILED"}[out.Status]}
	for _, st := range out.Tests {
		switch st.Status {
		case 0:
			res.Pass = append(res.Pass, st.Name)
		case 4: // the test does not apply here
		default:
			res.Fail++
		}
	}
	slices.Sort(res.Pass)
	return res
}
