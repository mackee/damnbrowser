package damntest_test

import (
	"strings"
	"testing"
	"time"

	"github.com/mackee/damnbrowser"
	"github.com/mackee/damnbrowser/damntest"
)

func TestDialogs(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/dialogs")
	remove, rename := page.GetByRole("button", "Delete"), page.GetByRole("button", "Rename")

	remove.Click()
	page.ExpectTitle("kept")
	page.ExpectDialog(damnbrowser.Confirm, "Delete it?")
	page.AcceptDialogs()
	remove.Click()
	page.ExpectTitle("deleted")
	rename.Click()
	page.ExpectTitle("Alice")
	page.OnDialog(func(d damnbrowser.Dialog) damnbrowser.Answer {
		return damnbrowser.Answer{Accept: true, Text: d.Default + " B."}
	})
	rename.Click()
	page.ExpectTitle("Alice B.")
	page.ExpectDialog(damnbrowser.Prompt, "Name?")
	page.ExpectDialog(damnbrowser.Prompt, "Name?")

	page.GetByLabel("Name").Fill("x")
	page.DismissDialogs()
	page.GetByRole("link", "About").Click()
	page.ExpectDialog(damnbrowser.BeforeUnload, "")
	page.ExpectURL("/dialogs")
	page.Goto("/about")
	page.ExpectURL("/dialogs")
	page.GetByLabel("Name").ExpectValue("x")
	page.AcceptDialogs()
	page.GetByRole("link", "About").Click()
	page.ExpectURL("/about")
}

// Without an answer, pages with unsaved changes do not get in the way.
func TestUnansweredLeaving(t *testing.T) {
	t.Parallel()
	page := damntest.Open(t, serve(t)+"/dialogs")
	page.GetByLabel("Name").Fill("x")
	page.GetByRole("link", "About").Click()
	page.ExpectURL("/about")
	page.ExpectDialog(damnbrowser.BeforeUnload, "")
}

func TestDialogFailures(t *testing.T) {
	t.Parallel()
	f := &failing{TB: t}
	page := damntest.Config{Timeout: 100 * time.Millisecond}.Open(f, serve(t)+"/dialogs")
	page.GetByRole("button", "Delete").Click()
	fails := func(run func(), want string) {
		t.Helper()
		f.message = ""
		done := make(chan struct{})
		go func() { defer close(done); run() }()
		<-done
		if !strings.Contains(f.message, want) {
			t.Errorf("the message is\n%s\nand lacks %q", f.message, want)
		}
	}
	fails(func() { page.ExpectDialog(damnbrowser.Confirm, "Delete?") }, `ExpectDialog("confirm", "Delete?"): there was no such dialog, but confirm "Delete it?" after 100ms`)
	page.ExpectDialog(damnbrowser.Confirm, "Delete it?")
	fails(func() { page.ExpectDialog(damnbrowser.Confirm, "Delete it?") }, "there was no such dialog after")
}
