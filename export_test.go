package damnbrowser

import (
	"testing"
	"time"
)

// SetActionWait shortens the wait of actions for a test.
func SetActionWait(t *testing.T, d time.Duration) {
	old := actionWait
	actionWait = d
	t.Cleanup(func() { actionWait = old })
}
