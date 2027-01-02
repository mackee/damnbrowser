package damnbrowser

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

// maxCost limits the size of a parsed document in memory, in units of an
// attribute, which takes about 50 bytes.
var maxCost = 6_000_000

// costOf returns what a node takes up. Its text is part of the source.
func costOf(n *html.Node) int { return nodeCost + len(n.Attr) }

const nodeCost = 3

// maxDocument limits the size of HTML before and after parsing in bytes. It is
// larger than maxBody, as decoding adds bytes and parsing adds tags.
var maxDocument int64 = 128 << 20

// parseDocument decodes a page and normalizes its HTML.
func parseDocument(ctx context.Context, body []byte, contentType string) (string, error) {
	enc, _, _ := charset.DetermineEncoding(body, contentType)
	source, err := io.ReadAll(io.LimitReader(enc.NewDecoder().Reader(bytes.NewReader(body)), maxDocument+1))
	if err != nil {
		return "", err
	}
	return normalize(ctx, string(source), true)
}

// normalize passes a document through an HTML5 parser, because linkedom does
// not supply the html, head and body tags a page leaves out.
//
// Formatting elements that are left open are repeated in each later block, so
// the result can be a thousand times larger than the source. The limits keep
// that from exhausting the memory of the process.
func normalize(ctx context.Context, source string, scripting bool) (string, error) {
	if int64(len(source)) > maxDocument {
		return "", fmt.Errorf("parse HTML: the source exceeds %d bytes", maxDocument)
	}
	r := &limitedReader{ctx: ctx, rest: source}
	doc, err := html.ParseWithOptions(r, html.ParseOptionEnableScripting(scripting), watch(r))
	if err != nil {
		return "", err
	}
	w := &limitedWriter{ctx: ctx}
	if err := html.Render(w, doc); err != nil {
		return "", err
	}
	return w.b.String(), nil
}

// watch lets r see the state of a parser before it starts. The html package has
// no way to limit or observe a parser, hence the reflection.
func watch(r *limitedReader) html.ParseOption {
	t := reflect.TypeFor[html.ParseOption]()
	return reflect.MakeFunc(t, func(args []reflect.Value) []reflect.Value {
		p := args[0].Elem()
		doc, open, tokenizer := p.FieldByName("doc"), p.FieldByName("afe"), p.FieldByName("tokenizer")
		node := reflect.TypeFor[*html.Node]()
		if !doc.IsValid() || doc.Type() != node || !open.IsValid() || open.Kind() != reflect.Slice || open.Type().Elem() != node ||
			!tokenizer.IsValid() || tokenizer.Type() != reflect.TypeFor[*html.Tokenizer]() {
			return nil
		}
		raw := tokenizer.Elem().FieldByName("raw")
		if !raw.IsValid() || raw.Kind() != reflect.Struct || raw.NumField() != 2 || !raw.Field(0).CanInt() || !raw.Field(1).CanInt() {
			return nil
		}
		r.doc = (*html.Node)(doc.UnsafePointer())
		r.open = func() (cost int) {
			for i := range open.Len() {
				cost += costOf((*html.Node)(open.Index(i).UnsafePointer()))
			}
			return cost
		}
		r.pending = func() int { return int(raw.Field(1).Int() - raw.Field(0).Int()) }
		return nil
	}).Interface().(html.ParseOption)
}

// limitedReader feeds a parser, and fails when its document gets too large.
type limitedReader struct {
	ctx  context.Context
	rest string
	doc  *html.Node
	// open returns the cost of the formatting elements that the parser repeats
	// in each new block, and pending the bytes of an unfinished token.
	open, pending func() int
	// growth is what may have been added since the document was measured.
	growth int
}

func (r *limitedReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.doc == nil {
		return 0, errors.New("parse HTML: this version of golang.org/x/net/html is not supported")
	}
	if r.rest == "" {
		return 0, io.EOF
	}
	// Measuring walks the whole tree, so it waits until there may be much more.
	if r.growth > maxCost/2 {
		r.growth = 0
		if exceeds(r.doc, maxCost) {
			return 0, errors.New("parse HTML: the document has too many elements and attributes")
		}
	}
	// A tag, and the text after it, can each repeat all open elements. To those
	// belong the ones in this read, whose attributes have at least two bytes. The
	// read ends before that adds up to much. It is not limited in bytes, as the
	// parser copies a long script or comment again on every read.
	n := min(len(b), len(r.rest))
	open, growth := r.open()+r.pending()/2, 0
	for i := 0; i < n; i++ {
		next := strings.IndexByte(r.rest[i:n], '<')
		if next < 0 {
			break
		}
		i += next
		open += nodeCost
		if growth += 2 * (open + i/2); growth > maxCost/32 {
			n = i + 1
		}
	}
	r.growth += growth
	copy(b, r.rest[:n])
	r.rest = r.rest[n:]
	return n, nil
}

// exceeds reports whether the nodes below root cost more than limit.
func exceeds(root *html.Node, limit int) bool {
	n := root
	for cost := 0; cost <= limit; cost += costOf(n) {
		next := n.FirstChild
		for next == nil {
			if n == root {
				return false
			}
			if next = n.NextSibling; next == nil {
				n = n.Parent
			}
		}
		n = next
	}
	return true
}

// limitedWriter collects a rendered document of at most maxDocument bytes.
type limitedWriter struct {
	ctx context.Context
	b   strings.Builder
}

func (w *limitedWriter) Write(b []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(w.b.Len()+len(b)) > maxDocument {
		return 0, fmt.Errorf("parse HTML: the document exceeds %d bytes", maxDocument)
	}
	return w.b.Write(b)
}
