package damnbrowser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"

	spidermonkey "github.com/goccy/go-spidermonkey"
)

// maxRedirects is the limit of the Fetch standard.
const maxRedirects = 20

// use says what a request is for, which decides about its cookies.
type use int

const (
	navigating use = iota // loads a document
	including             // fetch with credentials: "include"
	matching              // fetch with credentials: "same-origin", or loads a script
	omitting              // fetch with credentials: "omit"
	embedding             // loads an image, style sheet or font that the page shows but cannot read
	measuring             // loads one of these for a Layout, which tells the page about it
)

// sender is the document that makes a request.
type sender struct {
	use use
	// page is the URL of the document, or nil if the user opens a URL.
	page *url.URL
	// quiet leaves out the Referer.
	quiet bool
	// opaque is set if the document has an origin of its own, as the sandbox
	// attribute of an iframe can demand.
	opaque bool
	// above has the URLs of the documents around an iframe.
	above []*url.URL
	// admit returns an error if the request must not go to a URL.
	admit func(u *url.URL, redirected bool) error
}

type senderKey struct{}

// trusts reports whether a request may carry and set cookies. The same-origin
// policy is not enforced, so a page could read whatever another site shows to a
// user who is logged in there. Its cookies are therefore only used when the user
// agent as a whole goes to that site. A chain of redirects that has left the
// page's origin or site is not trusted again when it returns.
func (s sender) trusts(chain []*url.URL) bool {
	if s.opaque && s.use != navigating {
		return false
	}
	near := map[use]func(a, b *url.URL) bool{including: sameSite, embedding: sameSite, matching: sameOrigin, measuring: sameOrigin}[s.use]
	if near == nil {
		return s.use == navigating
	}
	return !slices.ContainsFunc(chain, func(u *url.URL) bool { return !near(s.page, u) })
}

// firstParty reports whether u is from the same site as all documents around the
// one that the request is for.
func (s sender) firstParty(u *url.URL) bool {
	return !slices.ContainsFunc(s.above, func(a *url.URL) bool { return !sameSite(a, u) })
}

// chain returns the URLs of the redirects that led to a request, and its own.
func chain(req *http.Request) []*url.URL {
	out := []*url.URL{req.URL}
	for req.Response != nil && req.Response.Request != nil {
		req = req.Response.Request
		out = append(out, req.URL)
	}
	slices.Reverse(out)
	return out
}

// origin returns the Origin for the last request of a chain. If another origin
// has redirected the request to a third one or back, it is not the page alone
// that chose the target, and browsers send "null".
func (s sender) origin(chain []*url.URL) string {
	if s.opaque {
		return "null"
	}
	for i, u := range chain[1:] {
		if from := chain[i]; !sameOrigin(s.page, from) && !sameOrigin(from, u) {
			return "null"
		}
	}
	return origin(s.page)
}

// sends reports whether a request carries the cookie, if it is for this URL.
func (s sender) sends(k cookie, req *http.Request) bool {
	if !s.trusts(chain(req)) {
		return false
	}
	if k.sameSite == http.SameSiteNoneMode {
		return true
	}
	if !s.firstParty(req.URL) {
		return false
	}
	if s.use != navigating || s.page == nil || !s.opaque && sameSite(s.page, req.URL) {
		return true
	}
	// Following a link counts as a visit of the user, but showing an iframe does not.
	return len(s.above) == 0 && k.sameSite != http.SameSiteStrictMode && isSafe(req.Method)
}

func isSafe(method string) bool { return method == http.MethodGet || method == http.MethodHead }

// referrer returns the Referer for a request to u by the default policy of
// browsers, strict-origin-when-cross-origin.
func (s sender) referrer(u *url.URL) string {
	switch {
	case s.page == nil || s.quiet || s.page.Scheme == "https" && u.Scheme != "https":
		return ""
	case sameOrigin(s.page, u):
		r := *s.page
		r.User, r.Fragment, r.RawFragment = nil, "", ""
		return r.String()
	default:
		return origin(s.page) + "/"
	}
}

func origin(u *url.URL) string { return u.Scheme + "://" + u.Host }

// transport adds what a browser adds to each request of a redirect chain, and
// keeps the cookies of each response.
type transport struct {
	base    http.RoundTripper
	cookies *CookieJar
	// own is base unless that is Browser.Transport, which others can use too.
	own *http.Transport
}

// CloseIdleConnections is called by the method of http.Client.
func (t *transport) CloseIdleConnections() {
	if t.own != nil {
		t.own.CloseIdleConnections()
	}
}

func (t *transport) RoundTrip(req *http.Request) (*http.Response, error) {
	s := req.Context().Value(senderKey{}).(sender)
	if s.admit != nil {
		if err := s.admit(req.URL, req.Response != nil); err != nil {
			if req.Body != nil {
				req.Body.Close()
			}
			return nil, err
		}
	}
	req = req.Clone(req.Context())
	set := func(name, value string) {
		req.Header.Del(name)
		if value != "" {
			req.Header.Set(name, value)
		}
	}
	set("Cookie", cookieHeader(t.cookies.at(req.URL), func(k cookie) bool { return s.sends(k, req) }))
	set("Referer", s.referrer(req.URL))
	set("Origin", "")
	urls := chain(req)
	trusted := s.trusts(urls)
	// foreign is set if a response is for the page only if the server says so.
	foreign := s.use != navigating && s.use != embedding && s.use != measuring && (s.opaque || slices.ContainsFunc(urls, func(u *url.URL) bool { return !sameOrigin(s.page, u) }))
	if s.page != nil && (!isSafe(req.Method) || foreign) {
		set("Origin", s.origin(urls))
	}
	checked := foreign && trusted
	if checked {
		if err := t.preflight(req); err != nil {
			if req.Body != nil {
				req.Body.Close()
			}
			return nil, err
		}
	}
	res, err := t.base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if trusted {
		for _, line := range res.Header.Values("Set-Cookie") {
			t.cookies.store(req.URL, line, !s.firstParty(req.URL))
		}
	}
	if checked && !shares(res, req.Header.Get("Origin")) {
		res.Body.Close()
		return nil, fmt.Errorf("%s does not let %s read responses with credentials", origin(req.URL), origin(s.page))
	}
	return res, nil
}

// preflight asks the server whether a page of another origin may send a request
// with cookies that a form could not send.
func (t *transport) preflight(req *http.Request) error {
	var names []string
	for name, values := range req.Header {
		if !isSimple(name, values) {
			names = append(names, strings.ToLower(name))
		}
	}
	simple := isSafe(req.Method) || req.Method == http.MethodPost
	if simple && len(names) == 0 {
		return nil
	}
	slices.Sort(names)
	ask := req.Clone(req.Context())
	ask.Method, ask.Body, ask.GetBody, ask.ContentLength = http.MethodOptions, nil, nil, 0
	ask.Header = http.Header{
		"Accept": {"*/*"}, "Origin": req.Header["Origin"], "User-Agent": req.Header["User-Agent"],
		"Access-Control-Request-Method": {req.Method},
	}
	if len(names) > 0 {
		ask.Header.Set("Access-Control-Request-Headers", strings.Join(names, ","))
	}
	res, err := t.base.RoundTrip(ask)
	if err != nil {
		return err
	}
	res.Body.Close()
	// "*" does not count, as the request has credentials.
	allows := func(header, name string, equal func(a, b string) bool) bool {
		for v := range strings.SplitSeq(strings.Join(res.Header.Values(header), ","), ",") {
			if equal(strings.TrimSpace(v), name) {
				return true
			}
		}
		return false
	}
	ok := res.StatusCode/100 == 2 && shares(res, req.Header.Get("Origin")) &&
		(simple || allows("Access-Control-Allow-Methods", req.Method, func(a, b string) bool { return a == b }))
	for _, name := range names {
		ok = ok && allows("Access-Control-Allow-Headers", name, strings.EqualFold)
	}
	if !ok {
		return fmt.Errorf("%s does not allow this %s request from %s", origin(req.URL), req.Method, req.Header.Get("Origin"))
	}
	return nil
}

// isSimple reports whether a page may send the header to another origin
// without asking.
func isSimple(name string, values []string) bool {
	value := strings.Join(values, ", ")
	switch name {
	case "Cookie", "Origin", "Referer", "User-Agent":
		return true // not chosen by the page, or harmless
	case "Accept", "Accept-Language", "Content-Language":
		return len(value) <= 128 && !strings.ContainsAny(value, "\"():<>?@[\\]{}")
	case "Content-Type":
		kind, _, err := mime.ParseMediaType(value)
		return err == nil && len(value) <= 128 && !strings.ContainsAny(value, "\"():<>?@[\\]{}") &&
			(kind == "application/x-www-form-urlencoded" || kind == "multipart/form-data" || kind == "text/plain")
	default:
		return false
	}
}

// shares reports whether the server lets origin read the response although the
// request had cookies.
func shares(res *http.Response, origin string) bool {
	return res.Header.Get("Access-Control-Allow-Origin") == origin && res.Header.Get("Access-Control-Allow-Credentials") == "true"
}

// follow is the CheckRedirect of the pages' client.
func follow(req *http.Request, via []*http.Request) error {
	if len(via) > maxRedirects {
		return errors.New("too many redirects")
	}
	// The client copies the headers of the first request to each one, so a chain
	// that has left the origin once must lose this every time.
	for _, r := range append(via[1:len(via):len(via)], req) {
		if !sameOrigin(via[0].URL, r.URL) {
			req.Header.Del("Authorization")
		}
	}
	return nil
}

// sender returns what requests of the document say about it.
func (d *document) sender(use use, page *url.URL) sender {
	return sender{use: use, page: page, opaque: d.opaque, above: d.page.above()}
}

// do sends a request on behalf of s.
func (p *Page) do(ctx context.Context, s sender, client *http.Client, req *http.Request) (*http.Response, error) {
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", p.agent)
	}
	return client.Do(req.WithContext(context.WithValue(ctx, senderKey{}, s)))
}

// get loads u for s and reads the body.
func (p *Page) get(s sender, u string) ([]byte, *http.Response, error) {
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, nil, err
	}
	return p.read(p.ctx, s, req)
}

// Fetch loads an image, style sheet or font for the page, for example to render its
// Snapshot, and returns the body and its Content-Type. The request is like one that the
// page causes by showing the file: it has the page's user agent and referrer, carries
// cookies only to the site of the page, and cannot reach private addresses unless the
// Browser allows it. The URL must be absolute. A status other than 2xx is an error.
//
// Unlike the other methods, Fetch may be called from several goroutines at once, but not
// during a call of another method.
func (p *Page) Fetch(ctx context.Context, url string) (body []byte, contentType string, err error) {
	if p.doc == nil {
		return nil, "", fmt.Errorf("damnbrowser: fetch: %w", p.absent())
	}
	return p.doc.fetch(ctx, embedding, url)
}

func (d *document) fetch(ctx context.Context, use use, url string) (body []byte, contentType string, err error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, "", fmt.Errorf("damnbrowser: fetch: %w", err)
	}
	body, res, err := d.page.read(ctx, d.sender(use, d.site), req)
	if err != nil {
		return nil, "", fmt.Errorf("damnbrowser: fetch: %w", err)
	}
	if res.StatusCode/100 != 2 {
		return nil, "", fmt.Errorf("damnbrowser: fetch %s: %s", url, res.Status)
	}
	return body, res.Header.Get("Content-Type"), nil
}

func (p *Page) read(ctx context.Context, s sender, req *http.Request) ([]byte, *http.Response, error) {
	res, err := p.do(ctx, s, p.client, req)
	if err != nil {
		return nil, nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(body)) > maxBody {
		return nil, nil, fmt.Errorf("get %s: body exceeds %d bytes", req.URL, maxBody)
	}
	return body, res, nil
}

// exchange is a fetch by the page. Only the goroutine that runs the page uses
// its fields.
type exchange struct {
	cancel context.CancelFunc
	body   io.ReadCloser
	size   int64
}

// end releases an exchange that has finished or that the page aborts.
func (d *document) end(id string) {
	if x := d.exchanges[id]; x != nil {
		x.cancel()
		if x.body != nil {
			x.body.Close()
		}
		delete(d.exchanges, id)
	}
}

// later runs work outside the goroutine of the page. Then it calls the page's
// callback with the error, or null, and the value that work's result returns.
func (d *document) later(callback *spidermonkey.Object, work func() func() (spidermonkey.Value, error)) {
	loop := d.web.Loop()
	loop.AddPending()
	go func() {
		result := work()
		loop.Post(func() error {
			defer loop.DonePending()
			defer callback.Free()
			value, err := result()
			if err != nil {
				_, err = callback.Call(spidermonkey.ValueOf(err.Error()))
				return err
			}
			_, err = callback.Call(spidermonkey.Null(), value)
			if o, ok := value.(*spidermonkey.Object); ok {
				o.Free()
			}
			return err
		})
	}()
}

// request is what js/src/fetch.ts passes for a fetch.
type request struct {
	ID          string      `json:"id"`
	Method      string      `json:"method"`
	URL         string      `json:"url"`
	From        string      `json:"from"`
	Headers     [][2]string `json:"headers"`
	Redirect    string      `json:"redirect"`
	Credentials string      `json:"credentials"`
}

// send starts a fetch. The callback gets the head of the response as JSON.
func (d *document) send(args []spidermonkey.Value) error {
	var r request
	if err := json.Unmarshal([]byte(args[0].String()), &r); err != nil {
		return err
	}
	var body io.Reader
	if o := args[1].Object(); o != nil {
		b, err := o.Bytes()
		if err != nil {
			return err
		}
		body = strings.NewReader(string(b))
	}
	req, err := http.NewRequest(r.Method, r.URL, body)
	if err != nil {
		return err
	}
	for _, h := range r.Headers {
		req.Header.Add(h[0], h[1])
	}
	s := d.sender(matching, d.location(r.From))
	switch r.Credentials {
	case "include":
		s.use = including
	case "omit":
		s.use = omitting
	}
	client := *d.page.client
	switch r.Redirect {
	case "manual":
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	case "error":
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return errors.New("redirects are not allowed") }
	}
	ctx, cancel := context.WithCancel(d.ctx)
	x := &exchange{cancel: cancel}
	d.exchanges[r.ID] = x
	d.later(args[2].Object(), func() func() (spidermonkey.Value, error) {
		res, err := d.page.do(ctx, s, &client, req)
		return func() (spidermonkey.Value, error) {
			if err != nil {
				d.end(r.ID)
				return nil, err
			}
			if ctx.Err() != nil {
				res.Body.Close()
				return nil, ctx.Err()
			}
			x.body = res.Body
			headers := [][2]string{}
			for name, values := range res.Header {
				// Browsers hide these from scripts.
				if name == "Set-Cookie" || name == "Set-Cookie2" {
					continue
				}
				for _, v := range values {
					headers = append(headers, [2]string{name, v})
				}
			}
			head, err := json.Marshal(map[string]any{
				"url": res.Request.URL.String(), "status": res.StatusCode, "statusText": http.StatusText(res.StatusCode),
				"redirected": res.Request.Response != nil, "headers": headers,
			})
			return spidermonkey.ValueOf(string(head)), err
		}
	})
	return nil
}

// receive reads the next part of a response. The callback gets its bytes, or
// null at the end.
func (d *document) receive(id string, callback *spidermonkey.Object) {
	x := d.exchanges[id]
	d.later(callback, func() func() (spidermonkey.Value, error) {
		var (
			n   int
			err = errors.New("the response was aborted")
			buf = make([]byte, 256<<10)
		)
		if x != nil {
			for n, err = 0, error(nil); n == 0 && err == nil; {
				n, err = x.body.Read(buf)
			}
		}
		return func() (spidermonkey.Value, error) {
			if n > 0 {
				if x.size += int64(n); x.size <= maxBody {
					return d.js.NewBytes(buf[:n])
				}
				err = fmt.Errorf("the response exceeds %d bytes", maxBody)
			}
			d.end(id)
			if err == io.EOF {
				return spidermonkey.Null(), nil
			}
			return nil, err
		}
	})
}
