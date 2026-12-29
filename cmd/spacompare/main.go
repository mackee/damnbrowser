// Command spacompare measures how much of the text that Chrome renders on
// client-side pages damnbrowser reproduces.
//
//	spacompare -out out URL...
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/cmd/spacompare/cdprender"
	readability "github.com/mackee/go-readability"
	"golang.org/x/net/html"
)

type target struct {
	name   string
	render func(ctx context.Context, url string) (html string, err error)
}

var errNoContent = errors.New("no main content")

func markdown(page string) (string, error) {
	article, err := readability.Extract(page, readability.DefaultOptions())
	if err != nil {
		return "", err
	}
	if article.Root == nil {
		return "", errNoContent
	}
	return readability.ToMarkdown(article.Root), nil
}

func main() {
	endpoint := flag.String("cdp", "", "WebSocket URL of another CDP browser to compare")
	chrome := flag.Bool("chrome", true, "render with a local headless Chrome, the reference for coverage")
	out := flag.String("out", "", "directory for the rendered HTML and Markdown")
	timeout := flag.Duration("timeout", 45*time.Second, "time limit for one page in one renderer")
	quiet := flag.Duration("quiet", 500*time.Millisecond, "how long a page must stay unchanged to count as rendered")
	jobs := flag.Int("j", 1, "pages to process at once; timings are only comparable with 1")
	verbose := flag.Bool("v", false, "log the console output of in-process pages")
	flag.Parse()
	if flag.NArg() == 0 {
		flag.Usage()
		os.Exit(2)
	}
	if err := run(*endpoint, *chrome, *out, *timeout, *quiet, *jobs, *verbose, flag.Args()); err != nil {
		log.Fatal(err)
	}
}

func run(endpoint string, chrome bool, out string, timeout, quiet time.Duration, jobs int, verbose bool, urls []string) error {
	ctx := context.Background()
	var targets []target
	if chrome {
		r, err := cdprender.Launch(ctx)
		if err != nil {
			return err
		}
		defer r.Close()
		r.Quiet = quiet
		targets = append(targets, target{"chrome", r.Render})
	}
	if endpoint != "" {
		r, err := cdprender.Connect(ctx, endpoint)
		if err != nil {
			return err
		}
		defer r.Close()
		r.Quiet = quiet
		targets = append(targets, target{"cdp", r.Render})
	}
	sm := &damnbrowser.Browser{}
	if verbose {
		sm.Logger = slog.New(slog.NewTextHandler(os.Stderr, nil))
	}
	targets = append(targets, target{"spidermonkey", func(ctx context.Context, url string) (string, error) {
		p, err := sm.Open(ctx, url)
		if err != nil {
			return "", err
		}
		defer p.Close()
		if err := p.WaitIdle(quiet, 0); err != nil {
			return "", err
		}
		return p.HTML()
	}})

	fmt.Println("| page | renderer | time | HTML bytes | text match | Markdown chars | Markdown match | note |")
	fmt.Println("|---|---|--:|--:|--:|--:|--:|---|")
	slots := make(chan struct{}, max(jobs, 1))
	rows := make([]chan result, len(urls))
	for i, u := range urls {
		rows[i] = make(chan result, 1)
		go func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			table, err := compare(ctx, targets, u, out, timeout)
			rows[i] <- result{table, err}
		}()
	}
	for _, row := range rows {
		r := <-row
		if r.err != nil {
			return r.err
		}
		fmt.Print(r.table)
	}
	return nil
}

type result struct {
	table string
	err   error
}

// compare renders u with every target and returns the table rows. The match
// columns are the share of Chrome's text that the renderer also produced.
func compare(ctx context.Context, targets []target, u, out string, timeout time.Duration) (string, error) {
	var table strings.Builder
	var refText, refMarkdown map[string]bool
	for _, t := range targets {
		c, cancel := context.WithTimeout(ctx, timeout)
		start := time.Now()
		page, err := t.render(c, u)
		took := time.Since(start)
		cancel()
		var md, note string
		if err == nil {
			md, err = markdown(page)
		}
		if errors.Is(err, errNoContent) {
			note = "no main content"
		} else if err != nil {
			note = strings.ReplaceAll(err.Error(), "|", "/")
		}
		textGrams, mdGrams := grams(pageText(page)), grams(md)
		if t.name == "chrome" {
			refText, refMarkdown = textGrams, mdGrams
		}
		fmt.Fprintf(&table, "| %s | %s | %.2fs | %d | %s | %d | %s | %s |\n", u, t.name, took.Seconds(), len(page),
			match(refText, textGrams), len([]rune(md)), match(refMarkdown, mdGrams), note)
		if out != "" {
			if err := save(filepath.Join(out, slug(u)), t.name, page, md); err != nil {
				return "", err
			}
		}
	}
	return table.String(), nil
}

// pageText returns the text of page outside scripts, styles and templates.
func pageText(page string) string {
	var b strings.Builder
	z := html.NewTokenizer(strings.NewReader(page))
	hidden := 0
	for {
		switch z.Next() {
		case html.ErrorToken:
			return b.String()
		case html.TextToken:
			if hidden == 0 {
				b.Write(z.Text())
			}
		case html.StartTagToken:
			if name, _ := z.TagName(); isHidden(string(name)) {
				hidden++
			}
		case html.EndTagToken:
			if name, _ := z.TagName(); isHidden(string(name)) && hidden > 0 {
				hidden--
			}
		}
	}
}

func isHidden(tag string) bool {
	switch tag {
	case "script", "style", "noscript", "template":
		return true
	}
	return false
}

// grams returns the set of 5-letter windows of s, ignoring case, spacing and
// punctuation, so it also works for languages written without spaces.
func grams(s string) map[string]bool {
	var letters []rune
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			letters = append(letters, r)
		}
	}
	const n = 5
	set := map[string]bool{}
	for i := 0; i+n <= len(letters); i++ {
		set[string(letters[i:i+n])] = true
	}
	return set
}

func match(reference, got map[string]bool) string {
	if len(reference) == 0 {
		return "-"
	}
	hit := 0
	for g := range reference {
		if got[g] {
			hit++
		}
	}
	return fmt.Sprintf("%.0f%%", 100*float64(hit)/float64(len(reference)))
}

var unsafe = regexp.MustCompile(`[^A-Za-z0-9.-]+`)

func slug(u string) string {
	if p, err := url.Parse(u); err == nil {
		u = p.Host + p.Path + p.Fragment
	}
	return strings.Trim(unsafe.ReplaceAllString(u, "_"), "_")
}

func save(dir, name, html, md string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, name+".html"), []byte(html), 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, name+".md"), []byte(md), 0o644)
}
