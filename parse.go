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

// maxNodes limits the number of nodes in a parsed document.
var maxNodes = 2_000_000

// maxDocument limits the size of HTML before and after parsing in bytes. It is
// larger than maxBody, as decoding adds bytes and parsing adds tags.
var maxDocument int64 = 128 << 20

// nodesPerTag is more than a tag and the text after it can add: for each of
// them the parser opens at most 512 elements.
const nodesPerTag = 1200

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
	doc, err := html.ParseWithOptions(r, html.ParseOptionEnableScripting(scripting), watch(&r.doc))
	if err != nil {
		return "", err
	}
	w := &limitedWriter{ctx: ctx}
	if err := html.Render(w, doc); err != nil {
		return "", err
	}
	return w.b.String(), nil
}

// watch stores the document that a parser builds in doc before it starts. The
// html package has no way to limit or observe a parser, hence the reflection.
func watch(doc **html.Node) html.ParseOption {
	t := reflect.TypeFor[html.ParseOption]()
	return reflect.MakeFunc(t, func(args []reflect.Value) []reflect.Value {
		if f := args[0].Elem().FieldByName("doc"); f.IsValid() && f.Type() == reflect.TypeFor[*html.Node]() {
			*doc = (*html.Node)(f.UnsafePointer())
		}
		return nil
	}).Interface().(html.ParseOption)
}

// limitedReader feeds a parser, and fails when its document gets too large.
type limitedReader struct {
	ctx  context.Context
	rest string
	doc  *html.Node
	// tags counts the tags that were read since the nodes were counted.
	tags int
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
	// Counting walks the whole tree, so it waits until the limit could be passed.
	most := maxNodes/nodesPerTag + 1
	if r.tags >= most {
		r.tags = 0
		if exceeds(r.doc, maxNodes) {
			return 0, fmt.Errorf("parse HTML: the document exceeds %d nodes", maxNodes)
		}
	}
	// Each read ends before there are too many tags. It is not limited in bytes,
	// as the parser copies a long script or comment again on every read.
	n := min(len(b), len(r.rest))
	for i := 0; i < n; i++ {
		next := strings.IndexByte(r.rest[i:n], '<')
		if next < 0 {
			break
		}
		i += next
		if r.tags++; r.tags == most {
			n = i + 1
		}
	}
	copy(b, r.rest[:n])
	r.rest = r.rest[n:]
	return n, nil
}

// exceeds reports whether there are more than limit nodes below root.
func exceeds(root *html.Node, limit int) bool {
	n := root
	for count := 0; count <= limit; count++ {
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
