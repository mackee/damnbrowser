module github.com/mackee/damnbrowser/cmd/spacompare

go 1.27

require (
	github.com/chromedp/cdproto v0.162.7
	github.com/chromedp/chromedp v0.25.0
	github.com/mackee/damnbrowser v0.0.0
	github.com/mackee/go-readability v0.4.0
	golang.org/x/net v0.65.0
)

require (
	github.com/go-json-experiment/json v0.0.0-20260213210345-44df1a37e875 // indirect
	github.com/goccy/go-spidermonkey v0.6.0 // indirect
	github.com/goccy/spidermonkeywasm2go v0.3.0 // indirect
	golang.org/x/crypto v0.61.0 // indirect
	golang.org/x/text v0.45.0 // indirect
)

replace github.com/mackee/damnbrowser => ../..
