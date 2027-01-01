package damnbrowser

import (
	"testing"
	"time"
)

// SetMaxMessages lowers the limit of waiting messages for a test.
func SetMaxMessages(t *testing.T, n int) {
	old := maxMessages
	maxMessages = n
	t.Cleanup(func() { maxMessages = old })
}

// SetActionWait shortens the wait of actions for a test.
func SetActionWait(t *testing.T, d time.Duration) {
	old := actionWait
	actionWait = d
	t.Cleanup(func() { actionWait = old })
}
