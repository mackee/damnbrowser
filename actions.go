package damnbrowser

import (
	"encoding/json"
	"fmt"
	"time"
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
	var obstacle string
	started := false
	done, err := p.drive(20*time.Millisecond, actionWait, func() (bool, error) {
		// Libraries such as jQuery add their listeners in a timer after the page
		// has loaded, so timers that are due come first.
		if !started {
			started = true
			return false, nil
		}
		var err error
		if p.frame != nil {
			p.frame.acted = time.Now()
		}
		obstacle, err = p.eval(fmt.Sprintf("__browser.actions.%s(...%s)", action, list))
		return obstacle == "" && err == nil, err
	})
	if err == nil && !done {
		err = fmt.Errorf("%s after %s", obstacle, actionWait)
	}
	if err != nil {
		return fmt.Errorf("damnbrowser: %s %s: %w", action, selector, err)
	}
	return nil
}
