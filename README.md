# damnbrowser

damnbrowser is a Go library that loads web pages inside your process. It runs the JavaScript of a page and gives you the resulting HTML, so you can read single-page apps without an external browser and without cgo. The JavaScript engine is [go-spidermonkey](https://github.com/goccy/go-spidermonkey).

damnbrowser is under development, and its API may change.

## Usage

```console
$ go get github.com/mackee/damnbrowser
```

```go
b := &damnbrowser.Browser{}
html, err := b.Render(ctx, "https://example.com/")
```

Use `Open` to work with the page:

```go
p, err := b.Open(ctx, "https://example.com/")
if err != nil {
	return err
}
defer p.Close()

// Wait until the DOM stops changing and no request is in flight.
if err := p.WaitIdle(0, 0); err != nil {
	return err
}
title, err := p.Eval("document.title")
```

You can also operate the page:

```go
if err := p.Fill("input[name=q]", "milk"); err != nil {
	return err
}
if err := p.Press("input[name=q]", "Enter"); err != nil {
	return err
}
found, err := p.WaitFor(`document.querySelector(".result")`, 0)
```

`Click`, `Fill`, `Press` and `Select` take a CSS selector and act on the first match. They wait up to 15 seconds for an element that is there and enabled, and fire the events that a user would cause. They do not wait for what the page does in response, so follow them with `WaitIdle` or `WaitFor`.

Links and forms can lead to other documents. `WaitIdle` and `WaitFor` load them, and the page keeps its cookies, `localStorage`, `sessionStorage` and history. This logs in and opens another URL as that user:

```go
if err := p.Fill("#password", password); err != nil {
	return err
}
if err := p.Click("button[type=submit]"); err != nil {
	return err
}
if err := p.WaitIdle(0, 0); err != nil {
	return err
}
if err := p.Goto("https://example.com/orders"); err != nil {
	return err
}
```

Each `Open` starts without cookies and with an empty `localStorage`, unless you give the `Browser` a place for them. All its pages then share them, so you log in once and can open several pages at the same time:

```go
jar := damnbrowser.NewCookieJar()
storage := damnbrowser.NewLocalStorage()
b := &damnbrowser.Browser{Jar: jar, LocalStorage: storage}
```

`json.Marshal(jar)` saves the cookies for the next run, and `json.Unmarshal(data, jar)` loads them. The same works for `storage`. The data includes session cookies and tokens, so whoever has it is logged in as you: protect it like a password. The jar also works with an `http.Client`.

Iframes are empty unless you set `LoadFrames`. Then their documents load and run like in a browser, and talk to the page with `postMessage`. `Frame` returns one as a `Page` that you can operate:

```go
b := &damnbrowser.Browser{LoadFrames: true}
p, err := b.Open(ctx, "https://example.com/checkout")
if err != nil {
	return err
}
defer p.Close()
f, err := p.Frame("iframe#payment")
if err != nil {
	return err // also if the site does not allow it
}
if err := f.Fill("input[name=card]", number); err != nil {
	return err
}
```

An iframe can come from any site that allows it. `X-Frame-Options`, the `frame-ancestors` and `frame-src` of a Content-Security-Policy, the `sandbox` attribute and the rule against unencrypted content in encrypted pages apply as in browsers. In pages of another site, an iframe only gets cookies with `SameSite=None`, and a `localStorage` apart from that of its own site. Each iframe takes about 15 MB and 0.2 seconds more, and a page can have 32.

Error pages open like any other page. Check the status if you need to tell them apart, for example to slow down when a site asks for it:

```go
if p.StatusCode() == http.StatusTooManyRequests {
	return fmt.Errorf("rate limited, retry after %s", p.Header().Get("Retry-After"))
}
```

To turn the page into Markdown, pass the HTML to a library such as [go-readability](https://github.com/mackee/go-readability).

To render or save what the page shows, use `Snapshot` instead of `HTML`. It returns HTML that looks the same without the scripts of the page: it includes the CSS rules that scripts inserted, what is entered in forms, and shadow trees. `Fetch` loads the images, style sheets and fonts that it refers to, as the page would: with its cookies, and not from private addresses.

## End-to-end tests

The package `damntest` writes tests in the style of Playwright, as plain Go tests and without a browser:

```go
func TestLogin(t *testing.T) {
	page := damntest.Open(t, server.URL+"/login")
	page.GetByLabel("Email").Fill("alice@example.com")
	page.GetByRole("button", "Log in").Click()
	page.ExpectURL("/")
	page.GetByText("Welcome, Alice").ExpectVisible()
}
```

Each method waits up to 5 seconds until it can succeed, and ends the test with a message if it cannot. `Config` changes the timeout and lets tests share a login. As there is no layout, these tests cannot notice that something is covered, off the screen or hidden by a stylesheet. `Config.Layout` accepts a layout engine that adds this, see `Browser.Layout`. Otherwise keep some tests in a real browser for that.

With [`httptest.NewTestServer`](https://pkg.go.dev/net/http/httptest#NewTestServer) the app needs no port, and pages can have the URLs of production:

```go
server := httptest.NewTestServer(t, handler)
page := damntest.Config{Transport: server.Client().Transport}.Open(t, "https://app.example.com/")
```

All requests go to the handler then, also those to other hosts. Without `damntest`, set `Browser.Transport`.

Tests can answer dialogs, also the question whether to leave a page with unsaved changes. Without an answer, dialogs are dismissed, and such pages are left:

```go
page.AcceptDialogs()
page.GetByRole("button", "Delete").Click()
page.ExpectDialog(damnbrowser.Confirm, "Delete this item?")

page.DismissDialogs() // stay on the page
page.GetByRole("link", "Home").Click()
page.ExpectDialog(damnbrowser.BeforeUnload, "")
page.ExpectURL("/edit")
```

`OnDialog` takes a function for other answers. Without `damntest`, use `Browser.Dialogs` or `Page.HandleDialogs`.

## Limitations

- There is no layout unless you set `Browser.Layout` to an engine that implements the interface `Layout`. Without one, elements have no size, and everything counts as visible. Pages that measure elements before they show content may come out incomplete, and actions also reach hidden elements.
- Links and forms that open another window, and downloads, are not followed. The page stays where it is, and the `Logger` receives a message.
- A page can go to another document up to 10 times during one call, as some pages reload themselves forever.
- Going back in the history loads the document again, with a GET request even if it was the answer to a form.
- Files cannot be chosen, and there is no drag and drop.
- Documents in iframes cannot access each other's DOM, also if they have the same origin: `contentDocument` is null, and other windows only offer `postMessage`, `location` and what else browsers allow between origins. Messages can hold what structured clones can, but no `Blob` or `MessagePort`.
- Iframes only load `http:` and `https:` URLs and `srcdoc`. The result of `HTML` and `Snapshot` does not include their documents; call it on the `Frame`. They have a history of their own, apart from that of the page. `Cross-Origin-Embedder-Policy` is not checked.
- What a script declares at its top level with `const`, `let` or `class` is not visible to other scripts if another script inserted it as inline code, or if it uses the name of a built-in object, such as `class Map`.
- CSS files are not loaded. They are in `document.styleSheets`, but without rules. Constructed style sheets (`new CSSStyleSheet()`) are not supported.
- Pages that share a `LocalStorage` see each other's changes, but get no `storage` events. `sessionStorage` and IndexedDB are not shared or saved.
- `import()` in a classic script resolves relative paths against the page, not against the script.
- A module that calls `import()` while it is still being evaluated cannot load a module that imports it back.

## Pages you do not trust

- Pages cannot connect to loopback, link-local or private addresses unless you set `AllowPrivateNetwork`, or a `Transport` of your own, which decides itself.
- Always pass a context with a deadline. `WaitIdle` has a time limit, but a script in an endless loop runs until the context ends.
- Each document has an interpreter of its own, limited to 1 GiB of memory, or 512 MiB in an iframe. With `LoadFrames`, a page can therefore use much more in total. An iframe cannot take the page to another URL unless it has the same origin or you have just acted in it. A page, script or response may be up to 64 MiB, and all modules of a document together up to 256 MiB.
- The same-origin policy is not enforced. A page can read any public URL that your process can reach, but not as the user who is logged in there: requests by scripts only carry cookies to the site of the page, and scripts only see the answer of another origin there if it allows that with CORS headers. Links and forms from other sites respect `SameSite`.
- CORS preflight requests are only made for requests that carry cookies to another origin of the same site. A page can send any other request to any public URL, without cookies.

- A shared jar gives every page the logins in it. A page cannot read the cookies of other sites, but its links and forms go there with them, as in a browser. Use a jar of its own for pages that should not do that. `LocalStorage` is separate for each origin.

## How much of a page it reproduces

This is the share of the text rendered by Chrome that damnbrowser also produced, over a few runs on 2026-12-29. These pages were used to find and fix bugs, so expect less on others.

| Page | Text reproduced |
|---|--:|
| docsify.js.org | 94–100% |
| docsify.js.org/#/quickstart | 97–99% |
| developer.apple.com/documentation/swift/array | 97–100% |
| petstore.swagger.io | 100% |
| redocly.github.io/redoc | 99% |
| TodoMVC, React and Vue | 100% |

You can measure other pages if Chrome is installed:

```console
$ cd cmd/spacompare
$ go run . -out out https://docsify.js.org/
```

## Layout of the repository

- `damnbrowser.go` runs the scripts of a document in order, resolves modules, decides when a page is idle, and blocks private addresses.
- `navigate.go` goes from one document to the next and keeps the history.
- `frames.go` runs the documents in iframes together with the page and passes messages between them, and `policy.go` decides which ones may load.
- `network.go` makes all requests, `cookies.go` keeps the cookies, and `storage.go` keeps `localStorage`.
- `actions.go` clicks, types and selects. What that does to the page is in `js/src`.
- `js/src` is the page environment in TypeScript. It adds what [linkedom](https://github.com/WebReflection/linkedom), the DOM, lacks (location, history, XMLHttpRequest, observers and more) and corrects some of its behavior. `js/page.bundle.js` is the bundle that the package embeds.
- `cmd/spacompare` is the comparison with Chrome, in a module of its own.

## Development

[aqua](https://aquaproj.github.io/) manages Go, Node.js, [Task](https://taskfile.dev/) and the other tools. Put `$(aqua root-dir)/bin` first in your `PATH`.

```console
$ aqua install
$ task build     # type-check the TypeScript and bundle it
$ task test      # Go and JavaScript tests
$ task wpt       # Web Platform Tests; the first run downloads them
$ task audit     # known vulnerabilities, also in the bundled libraries
$ task mutation  # mutation testing; takes several minutes
```

- **Web Platform Tests** are the tests that browser vendors share. The suite runs the parts about the DOM, events, forms, focus, history, scripts, XMLHttpRequest and storage at a fixed commit, without the files that need iframes, WebDriver or the WPT server. About 39% of the subtests pass. `testdata/wpt/expectations.json` lists them, and the run fails when one stops passing or a new one passes. `task wpt:update` records the current results.
- **Property-based tests** use fast-check and rapid.
- **Mutation testing** uses Stryker, which fails below 90%, and gremlins.

## License

MIT. The licenses of the libraries in `js/page.bundle.js` are in `js/THIRD_PARTY_LICENSES.txt`.
