package damntest

import (
	"fmt"
	"log/slog"
	"slices"

	"github.com/mackee/damnbrowser"
)

// dialogs is what the views of a page share about its dialogs.
type dialogs struct {
	log    *slog.Logger
	answer func(damnbrowser.Dialog) damnbrowser.Answer
	// seen has those that no ExpectDialog has asked for.
	seen []damnbrowser.Dialog
}

func (ds *dialogs) show(d damnbrowser.Dialog) damnbrowser.Answer {
	ds.seen = append(ds.seen, d)
	if ds.answer != nil {
		return ds.answer(d)
	}
	if d.Kind == damnbrowser.BeforeUnload {
		return damnbrowser.Answer{Accept: true}
	}
	ds.log.Warn("dialog dismissed: use OnDialog or AcceptDialogs to answer it", "kind", d.Kind, "message", d.Message)
	return damnbrowser.Answer{}
}

// OnDialog sets the function that answers alert(), confirm(), prompt() and the
// question whether to leave a page with unsaved changes, in the page and its
// iframes, from now on. It must not use the page, which waits for the answer, and
// may call t.Error but not t.Fatal, as it can run in another goroutine.
// Without one, dialogs are dismissed, but pages with unsaved changes are left.
func (p *Page) OnDialog(answer func(damnbrowser.Dialog) damnbrowser.Answer) {
	p.dialogs.answer = answer
}

// AcceptDialogs answers all dialogs from now on with OK, and prompts with the
// text that they suggest.
func (p *Page) AcceptDialogs() {
	p.OnDialog(func(d damnbrowser.Dialog) damnbrowser.Answer {
		return damnbrowser.Answer{Accept: true, Text: d.Default}
	})
}

// DismissDialogs answers all dialogs from now on with Cancel. Pages with unsaved
// changes are not left then.
func (p *Page) DismissDialogs() {
	p.OnDialog(func(damnbrowser.Dialog) damnbrowser.Answer { return damnbrowser.Answer{} })
}

// ExpectDialog waits until a dialog has been shown, also if that was before the
// call. Each dialog counts once. The message of damnbrowser.BeforeUnload is
// empty.
func (p *Page) ExpectDialog(kind damnbrowser.DialogKind, message string) {
	p.t.Helper()
	p.attempt(fmt.Sprintf("ExpectDialog(%q, %q)", kind, message), false, func() (string, error) {
		i := slices.IndexFunc(p.dialogs.seen, func(d damnbrowser.Dialog) bool { return d.Kind == kind && d.Message == message })
		if i < 0 {
			obstacle := "there was no such dialog"
			for _, d := range p.dialogs.seen {
				obstacle += fmt.Sprintf(", but %s %q", d.Kind, d.Message)
			}
			return obstacle, nil
		}
		p.dialogs.seen = slices.Delete(p.dialogs.seen, i, i+1)
		return "", nil
	})
}
