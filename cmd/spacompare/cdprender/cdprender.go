// Package cdprender renders pages in an external browser over the Chrome
// DevTools Protocol.
package cdprender

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

// Renderer opens one tab per Render call. Close releases the browser connection.
type Renderer struct {
	// Quiet is how long the DOM must stay unchanged, with no request in
	// flight, to count as rendered.
	Quiet time.Duration
	// MaxWait bounds the wait for quiet; the page is returned as it is then.
	MaxWait time.Duration

	browser context.Context
	cancels []context.CancelFunc
}

// Connect attaches to a running browser. endpoint is its browser WebSocket
// URL, such as ws://127.0.0.1:9222/devtools/browser/ID.
func Connect(ctx context.Context, endpoint string) (*Renderer, error) {
	alloc, cancel := remote.NewAllocator(ctx, endpoint)
	return start(alloc, cancel)
}

// Launch starts a headless Chrome found on this machine.
func Launch(ctx context.Context) (*Renderer, error) {
	alloc, cancel := chromedp.NewExecAllocator(ctx, chromedp.DefaultExecAllocatorOptions[:]...)
	return start(alloc, cancel)
}

func start(alloc context.Context, cancelAlloc context.CancelFunc) (*Renderer, error) {
	browser, cancel := chromedp.NewContext(alloc, chromedp.WithErrorf(logError))
	r := &Renderer{
		Quiet:   500 * time.Millisecond,
		MaxWait: 15 * time.Second,
		browser: browser,
		cancels: []context.CancelFunc{cancel, cancelAlloc},
	}
	if err := chromedp.Do(browser); err != nil {
		r.Close()
		return nil, fmt.Errorf("cdprender: connect to browser: %w", err)
	}
	return r, nil
}

// Close closes the connection, and the browser if Launch started it.
func (r *Renderer) Close() {
	for _, cancel := range r.cancels {
		cancel()
	}
}

// Render loads url in a new tab and returns the HTML once the page is quiet.
func (r *Renderer) Render(ctx context.Context, url string) (string, error) {
	tab, cancel := chromedp.NewContext(r.browser)
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()

	var html string
	inflight := &requests{open: map[network.RequestID]time.Time{}}
	err := chromedp.Listen(tab, inflight.observe)
	if err == nil {
		err = chromedp.Do(tab, chromedp.Navigate(url))
	}
	if err == nil {
		err = r.settle(tab, inflight, &html)
	}
	if err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return "", fmt.Errorf("cdprender: render %s: %w", url, err)
	}
	return html, nil
}

func (r *Renderer) settle(ctx context.Context, inflight *requests, html *string) error {
	start := time.Now()
	changed := start
	for {
		now, err := chromedp.Run(ctx, chromedp.Evaluate[string](`document.documentElement.outerHTML`))
		if err != nil {
			// The page navigated itself; the next poll sees the new document.
			if !strings.Contains(err.Error(), "context was destroyed") || time.Since(start) >= r.MaxWait {
				return err
			}
			now = ""
		}
		if now != *html || inflight.count() > 0 {
			*html, changed = now, time.Now()
		}
		if time.Since(changed) >= r.Quiet || time.Since(start) >= r.MaxWait {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// logError drops the complaint about messages with neither params nor result,
// which some browsers other than Chrome send for events that carry no data.
func logError(format string, args ...any) {
	if msg := fmt.Sprintf(format, args...); !strings.Contains(msg, "msg missing params or result") {
		log.Print("cdprender: ", msg)
	}
}

// longRequest is the age from which a request counts as a stream or long poll
// that the page does not wait for.
const longRequest = 5 * time.Second

// requests tracks the network requests a tab has in flight.
type requests struct {
	mu   sync.Mutex
	open map[network.RequestID]time.Time
}

func (r *requests) observe(ev any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switch ev := ev.(type) {
	case *network.EventRequestWillBeSent:
		r.open[ev.RequestID] = time.Now()
	case *network.EventLoadingFinished:
		delete(r.open, ev.RequestID)
	case *network.EventLoadingFailed:
		delete(r.open, ev.RequestID)
	}
}

func (r *requests) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, start := range r.open {
		if time.Since(start) < longRequest {
			n++
		}
	}
	return n
}
