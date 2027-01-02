package damnbrowser

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/mackee/damnbrowser/internal/bridge"
)

// actionWait is how long an action waits until it can happen.
var actionWait = 15 * time.Second

// Click clicks the first element that matches the CSS selector, with the
// pointer and mouse events of a real click. It follows links, toggles checkboxes
// and submits forms as a browser does.
//
// Like all actions it waits up to 15s for an element that is there and not
// disabled, and does not wait for what the page does in response; use WaitIdle
// or WaitFor for that, also when the page goes to another document. As there is no layout, it also clicks elements that are
// hidden or covered.
func (p *Page) Click(selector string) error { return p.act("click", selector) }

// Fill replaces the value of a text field, a date or similar input, or an
// editable element. A text field fires its change event when it loses the focus
// or Enter is pressed.
func (p *Page) Fill(selector, text string) error { return p.act("fill", selector, text) }

// Press focuses the first element that matches selector and presses a key: a
// single character or a name like Enter, Tab, Escape, Backspace or ArrowDown.
// Characters are typed into text fields, and Enter submits their form.
func (p *Page) Press(selector, key string) error { return p.act("press", selector, key) }

// Select chooses the options with the given values, or else labels, in a select
// element. It waits for options that are not there yet.
func (p *Page) Select(selector string, options ...string) error {
	return p.act("select", selector, options...)
}

func (p *Page) act(action, selector string, args ...string) error {
	list, err := json.Marshal(append([]string{selector}, args...))
	if err != nil {
		return err
	}
	obstacle, err := p.attempt(true, actionWait, func() (string, error) {
		return p.eval(fmt.Sprintf("__browser.actions.%s(...%s)", action, list))
	})
	if err == nil && obstacle != "" {
		err = fmt.Errorf("%s after %s", obstacle, actionWait)
	}
	if err != nil {
		return fmt.Errorf("damnbrowser: %s %s: %w", action, selector, err)
	}
	return nil
}

// attempt drives the page until try returns no obstacle, and returns the last
// obstacle if that does not happen within maxWait. It is acting if try does what
// a user does.
func (p *Page) attempt(acting bool, maxWait time.Duration, try func() (obstacle string, err error)) (string, error) {
	obstacle := "the page is still loading"
	started := false
	done, err := p.drive(20*time.Millisecond, maxWait, func() (bool, error) {
		// Libraries such as jQuery add their listeners in a timer after the page
		// has loaded, so timers that are due come first.
		if acting && !started {
			started = true
			return false, nil
		}
		if acting && p.frame != nil {
			p.frame.acted = time.Now()
		}
		var err error
		doc := p.doc
		obstacle, err = try()
		if acting && doc != nil && obstacle == "" {
			// The documents around an iframe count as used too.
			doc.acted = true
			for _, a := range p.ancestors() {
				a.acted = true
			}
		}
		return obstacle == "" && err == nil, err
	})
	if err != nil || done {
		return "", err
	}
	return obstacle, nil
}

func init() {
	bridge.Attempt = func(page any, acting bool, maxWait time.Duration, try func() (string, error)) (string, error) {
		return page.(*Page).attempt(acting, maxWait, try)
	}
}
