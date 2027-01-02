package damnbrowser

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

// repeated returns a small source in which each paragraph repeats the n open elements.
func repeated(n, paragraphs int) string {
	var b strings.Builder
	b.WriteString("<p>")
	for i := range n {
		fmt.Fprintf(&b, "<b a=%d>", i)
	}
	b.WriteString(strings.Repeat("<p>x", paragraphs))
	return b.String()
}

func TestNormalizeLimits(t *testing.T) {
	cost, size := maxCost, maxDocument
	maxCost, maxDocument = 300_000, 1<<20
	t.Cleanup(func() { maxCost, maxDocument = cost, size })

	var attributes strings.Builder
	for i := range 1000 {
		fmt.Fprintf(&attributes, " a%d", i)
	}
	for name, source := range map[string]string{
		"elements":   repeated(450, 100_000),
		"attributes": "<p>" + strings.Repeat("<b"+attributes.String()+">", 3) + "<i><u" + attributes.String() + ">" + strings.Repeat("<p>x", 100_000),
	} {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		_, err := normalize(t.Context(), source, false)
		runtime.ReadMemStats(&after)
		if err == nil || !strings.Contains(err.Error(), "too many elements") {
			t.Errorf("%s: %v", name, err)
		}
		if used := (after.TotalAlloc - before.TotalAlloc) >> 20; used > 100 {
			t.Errorf("%s: %d MB were allocated before the parser stopped", name, used)
		}
	}

	attribute := "<p><b a='" + strings.Repeat("x", 100_000) + "'>" + strings.Repeat("<p>x", 20)
	if _, err := normalize(t.Context(), attribute, false); err == nil || !strings.Contains(err.Error(), "the document exceeds 1048576 bytes") {
		t.Errorf("a document with too many bytes: %v", err)
	}
	if _, err := normalize(t.Context(), strings.Repeat("x", 1<<20+1), false); err == nil || !strings.Contains(err.Error(), "the source") {
		t.Errorf("a source with too many bytes: %v", err)
	}
	if got, err := normalize(t.Context(), repeated(2, 2), false); err != nil || strings.Count(got, "<b ") != 6 {
		t.Errorf("a small document is parsed as %s, %v", got, err)
	}
	// Many tags without repetition are fine.
	if _, err := normalize(t.Context(), strings.Repeat("<i class=a></i>", 20_000), false); err != nil {
		t.Error(err)
	}
}

// The parser copies a long script again on each read, so reads have to be as
// large as it asks for unless there are many tags.
func TestLimitedReader(t *testing.T) {
	zero := func() int { return 0 }
	r := &limitedReader{ctx: t.Context(), doc: &html.Node{}, open: zero, pending: zero, rest: strings.Repeat("x", 1<<20) + strings.Repeat("<i>", 10_000)}
	b := make([]byte, 1<<20)
	if n, err := r.Read(b); n != len(b) || err != nil {
		t.Errorf("read %d bytes without tags, %v", n, err)
	}
	tags := func() int {
		n, err := r.Read(b)
		if err != nil {
			t.Error(err)
		}
		return strings.Count(string(b[:n]), "<")
	}
	few := tags()
	r.open = func() int { return 10_000 }
	if fewer := tags(); few < 50 || few > 1000 || fewer > 12 {
		t.Errorf("read %d tags at once, and %d with many open elements", few, fewer)
	}
	r.open, r.pending = zero, func() int { return 20_000 }
	if fewer := tags(); fewer > 12 {
		t.Errorf("read %d tags at once after the start of a long tag", fewer)
	}
}

func TestNormalizeCanceled(t *testing.T) {
	if got, err := normalize(&canceledLater{t.Context(), 1}, repeated(1, 10_000), false); err != context.Canceled {
		t.Errorf("parsing goes on: %d bytes, %v", len(got), err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := (&limitedWriter{ctx: ctx}).Write([]byte("x")); err != context.Canceled {
		t.Errorf("rendering goes on: %v", err)
	}
}

// canceledLater is canceled once Err has been called left times.
type canceledLater struct {
	context.Context
	left int
}

func (c *canceledLater) Err() error {
	if c.left--; c.left < 0 {
		return context.Canceled
	}
	return nil
}

func TestExceeds(t *testing.T) {
	doc, err := html.Parse(strings.NewReader("<p class=a>a<b>b</b></p><!--c-->"))
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for range doc.Descendants() {
		total += nodeCost
	}
	total++ // the attribute
	if exceeds(doc, total) || !exceeds(doc, total-1) {
		t.Errorf("a cost of %d is not counted right", total)
	}
}
