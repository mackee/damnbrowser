package damnbrowser

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/goccy/go-spidermonkey"
)

// DialogKind says which dialog a page shows.
type DialogKind string

const (
	Alert   DialogKind = "alert"
	Confirm DialogKind = "confirm"
	Prompt  DialogKind = "prompt"
	// BeforeUnload is the question whether to leave a page that has unsaved
	// changes. As in browsers, a page can only ask it after an action such as
	// Page.Click.
	BeforeUnload DialogKind = "beforeunload"
)

// Dialog is a question of a page to its user.
type Dialog struct {
	Kind DialogKind
	// Message is empty for BeforeUnload, as browsers do not show that of the page.
	Message string
	// Default is the text that a Prompt suggests.
	Default string
}

// Answer is what the user does with a Dialog. The zero value dismisses it, which
// means to stay for BeforeUnload.
type Answer struct {
	Accept bool
	// Text is the answer to a Prompt.
	Text string
}

// ErrStayed is the error of Goto if the page asked whether to leave it, and the
// answer was to stay.
var ErrStayed = errors.New("the page was not left, as the dialog was dismissed")

// HandleDialogs sets the function that answers the dialogs of the page and its
// iframes from now on, in place of Browser.Dialogs. The page waits for the
// answer, so the function must not use the page.
func (p *Page) HandleDialogs(answer func(Dialog) Answer) { p.root().dialogs = answer }

// ask shows a dialog of the document.
func (d *document) ask(q Dialog) Answer {
	root := d.page.root()
	// Who stays by mistake is stuck, so without an answer pages are left.
	unasked := Answer{Accept: q.Kind == BeforeUnload}
	switch {
	case d.denied.modals:
		d.page.log.Warn("dialog not shown: the sandbox of the iframe does not allow it", "kind", q.Kind, "message", q.Message)
	case d.page != root && q.Kind != BeforeUnload && !d.allowed(root.doc):
		d.page.log.Warn("dialog not shown: the iframe is from another origin", "kind", q.Kind, "message", q.Message)
	case root.dialogs != nil:
		return root.dialogs(q)
	case q.Kind != BeforeUnload:
		d.page.log.Info("dialog dismissed: nobody handles it", "kind", q.Kind, "message", q.Message)
	}
	return unasked
}

// dialogCall does what Host.dialog in js/src/page.ts describes.
func (d *document) dialogCall(args []spidermonkey.Value) (spidermonkey.Value, error) {
	if len(args) != 3 {
		return nil, errors.New("dialog: wrong number of arguments")
	}
	q := Dialog{Kind: DialogKind(args[0].String()), Message: args[1].String(), Default: args[2].String()}
	// Only mayLeave asks BeforeUnload, which iframes from other origins may do too.
	if q.Kind != Alert && q.Kind != Confirm && q.Kind != Prompt {
		return nil, fmt.Errorf("dialog: unknown kind %q", q.Kind)
	}
	a := d.ask(q)
	if !a.Accept {
		return spidermonkey.ValueOf("null"), nil
	}
	text, err := json.Marshal(a.Text)
	return spidermonkey.ValueOf(string(text)), err
}

// mayLeave asks the documents of the page and its iframes whether they can be
// left.
func (p *Page) mayLeave() (bool, error) {
	for _, q := range p.family() {
		d := q.doc
		if d == nil {
			continue
		}
		next := q.next
		asks, err := d.eval("__browser.asksToStay()")
		// A document cannot go elsewhere while it is being left.
		q.next = next
		if err != nil {
			if p.ctx.Err() != nil {
				return false, err
			}
			// A document that no longer works must not hold the page.
			p.log.Warn("page not asked whether it can be left", "error", err)
			continue
		}
		if asks == "true" && d.acted && !d.ask(Dialog{Kind: BeforeUnload}).Accept {
			return false, nil
		}
	}
	return true, nil
}
