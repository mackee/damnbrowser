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

Error pages open like any other page. Check the status if you need to tell them apart, for example to slow down when a site asks for it:

```go
if p.StatusCode() == http.StatusTooManyRequests {
	return fmt.Errorf("rate limited, retry after %s", p.Header().Get("Retry-After"))
}
```

To turn the page into Markdown, pass the HTML to a library such as [go-readability](https://github.com/mackee/go-readability).

## Limitations

- There is no layout. Elements have no size, and everything counts as visible. Pages that measure elements before they show content may come out incomplete, and actions also reach hidden elements.
- Leaving the page, for example through a link or by assigning `location.href`, changes the URL but does not load the new document. Forms are only sent if the page does so itself: a plain POST form is not. The `Logger` receives a message in both cases.
- `confirm()` and `prompt()` return as if the user had dismissed them. Files cannot be chosen, and there is no drag and drop.
- Iframes are not loaded, and cookies are not sent with requests.
- `import()` in a classic script resolves relative paths against the page, not against the script.
- A module that calls `import()` while it is still being evaluated cannot load a module that imports it back.

## Pages you do not trust

- Pages cannot connect to loopback, link-local or private addresses unless you set `AllowPrivateNetwork`.
- Always pass a context with a deadline. `WaitIdle` has a time limit, but a script in an endless loop runs until the context ends.
- Each page has an interpreter of its own, limited to 1 GiB of memory. A page or script may be up to 64 MiB, and all modules of a page together up to 256 MiB.
- The same-origin policy is not enforced. A page can read any public URL that your process can reach.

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

- `damnbrowser.go` fetches pages, runs their scripts in order, resolves modules, decides when a page is idle, and blocks private addresses.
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

- **Web Platform Tests** are the tests that browser vendors share. The suite runs the parts about the DOM, events, forms, focus, history, scripts, XMLHttpRequest and storage at a fixed commit, without the files that need iframes, WebDriver or the WPT server. About 38% of the subtests pass. `testdata/wpt/expectations.json` lists them, and the run fails when one stops passing or a new one passes. `task wpt:update` records the current results.
- **Property-based tests** use fast-check and rapid.
- **Mutation testing** uses Stryker, which fails below 90%, and gremlins.

## License

MIT. The licenses of the libraries in `js/page.bundle.js` are in `js/THIRD_PARTY_LICENSES.txt`.
