package damntest

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// Locator describes how to find elements. It looks for them anew each time it is
// used. Actions and expectations fail if it matches several elements, except for
// ExpectCount; use First, Last or Nth to choose one.
type Locator struct {
	p     *Page
	chain []step
	desc  string
}

// step is a Step in js/src/locator.ts.
type step struct {
	By    string  `json:"by"`
	Value string  `json:"value"`
	Name  *string `json:"name,omitempty"`
	Exact bool    `json:"exact,omitempty"`
	Chain []step  `json:"chain,omitempty"`
	Index int     `json:"index"`
}

func (p *Page) root() *Locator { return &Locator{p: p} }

// GetByRole finds elements by their ARIA role, such as button, link, heading,
// textbox, checkbox, dialog or row, and optionally their accessible name. Hidden
// elements do not match. The name matches as in GetByText.
func (p *Page) GetByRole(role string, name ...string) *Locator {
	return p.root().GetByRole(role, name...)
}

// GetByText finds the innermost elements that contain text, in upper or lower
// case. Use Exact to match the whole text in the same case.
func (p *Page) GetByText(text string) *Locator { return p.root().GetByText(text) }

// GetByLabel finds form controls by the text of their label or their aria-label.
func (p *Page) GetByLabel(text string) *Locator { return p.root().GetByLabel(text) }

// GetByPlaceholder finds form controls by their placeholder.
func (p *Page) GetByPlaceholder(text string) *Locator { return p.root().GetByPlaceholder(text) }

// GetByAltText finds images by their alternative text.
func (p *Page) GetByAltText(text string) *Locator { return p.root().GetByAltText(text) }

// GetByTitle finds elements by their title attribute.
func (p *Page) GetByTitle(text string) *Locator { return p.root().GetByTitle(text) }

// GetByTestID finds elements by their data-testid attribute, which has to be equal.
func (p *Page) GetByTestID(id string) *Locator { return p.root().GetByTestID(id) }

// Locator finds elements by a CSS selector. Unlike the other locators it does not
// look into shadow trees.
func (p *Page) Locator(selector string) *Locator { return p.root().Locator(selector) }

// GetByRole is like Page.GetByRole, inside the elements that l finds.
func (l *Locator) GetByRole(role string, name ...string) *Locator {
	s := step{By: "role", Value: role}
	args := []string{role}
	if len(name) > 1 {
		panic("damntest: GetByRole takes at most one name")
	}
	if len(name) == 1 {
		s.Name = &name[0]
		args = append(args, name[0])
	}
	return l.then(s, "GetByRole", args...)
}

// GetByText is like Page.GetByText, inside the elements that l finds.
func (l *Locator) GetByText(text string) *Locator { return l.by("text", "GetByText", text) }

// GetByLabel is like Page.GetByLabel, inside the elements that l finds.
func (l *Locator) GetByLabel(text string) *Locator { return l.by("label", "GetByLabel", text) }

// GetByPlaceholder is like Page.GetByPlaceholder, inside the elements that l finds.
func (l *Locator) GetByPlaceholder(text string) *Locator {
	return l.by("placeholder", "GetByPlaceholder", text)
}

// GetByAltText is like Page.GetByAltText, inside the elements that l finds.
func (l *Locator) GetByAltText(text string) *Locator { return l.by("alt", "GetByAltText", text) }

// GetByTitle is like Page.GetByTitle, inside the elements that l finds.
func (l *Locator) GetByTitle(text string) *Locator { return l.by("title", "GetByTitle", text) }

// GetByTestID is like Page.GetByTestID, inside the elements that l finds.
func (l *Locator) GetByTestID(id string) *Locator { return l.by("testid", "GetByTestID", id) }

// Locator is like Page.Locator, inside the elements that l finds.
func (l *Locator) Locator(selector string) *Locator { return l.by("css", "Locator", selector) }

// HasText keeps the elements that contain text, such as the row of a table.
func (l *Locator) HasText(text string) *Locator { return l.by("hasText", "HasText", text) }

// Has keeps the elements in which inner finds something.
func (l *Locator) Has(inner *Locator) *Locator {
	next := l.then(step{By: "has", Chain: inner.chain}, "Has")
	next.desc = l.desc + ".Has(" + inner.String() + ")"
	return next
}

// First keeps the first element.
func (l *Locator) First() *Locator { return l.then(step{By: "nth"}, "First") }

// Last keeps the last element.
func (l *Locator) Last() *Locator { return l.then(step{By: "nth", Index: -1}, "Last") }

// Nth keeps the element at index i, counted from 0.
func (l *Locator) Nth(i int) *Locator {
	next := l.then(step{By: "nth", Index: i}, "Nth")
	next.desc = fmt.Sprintf("%s.Nth(%d)", l.desc, i)
	return next
}

// Exact makes the text or name before it match as a whole and in the same case:
// GetByRole("button", "Save").Exact().
func (l *Locator) Exact() *Locator {
	next := l.then(step{}, "Exact")
	next.chain = slices.Clone(l.chain)
	if len(next.chain) > 0 {
		next.chain[len(next.chain)-1].Exact = true
	}
	return next
}

func (l *Locator) by(by, method, value string) *Locator {
	return l.then(step{By: by, Value: value}, method, value)
}

func (l *Locator) then(s step, method string, args ...string) *Locator {
	quoted := make([]string, len(args))
	for i, arg := range args {
		quoted[i] = strconv.Quote(arg)
	}
	return &Locator{p: l.p, chain: append(slices.Clip(l.chain), s), desc: l.desc + "." + method + "(" + strings.Join(quoted, ", ") + ")"}
}

// String returns the calls that made l.
func (l *Locator) String() string { return strings.TrimPrefix(l.desc, ".") }

// Click clicks the element with the events of a real click. Like all actions, it
// waits for a visible element that is not disabled, but not for what the page
// does in response; an expectation after it does.
func (l *Locator) Click() { l.p.t.Helper(); l.act("Click()", "click") }

// Fill replaces the value of a text field, a date or similar input, or an
// editable element.
func (l *Locator) Fill(text string) {
	l.p.t.Helper()
	l.act(fmt.Sprintf("Fill(%q)", text), "fill", text)
}

// Press focuses the element and presses a key: a single character or a name like
// Enter, Tab, Escape, Backspace or ArrowDown.
func (l *Locator) Press(key string) {
	l.p.t.Helper()
	l.act(fmt.Sprintf("Press(%q)", key), "press", key)
}

// Select chooses options of a select element by their value or label.
func (l *Locator) Select(options ...string) {
	l.p.t.Helper()
	l.act(fmt.Sprintf("Select(%q)", options), "select", options...)
}

// Check turns on a checkbox, radio button or switch.
func (l *Locator) Check() { l.p.t.Helper(); l.toggle("Check()", "checked") }

// Uncheck turns off a checkbox or switch.
func (l *Locator) Uncheck() { l.p.t.Helper(); l.toggle("Uncheck()", "unchecked") }

// Blur takes the focus from the element, which makes many forms validate it.
func (l *Locator) Blur() { l.p.t.Helper(); l.eval("Blur()", "(e) => e.blur()") }

// Eval calls a JavaScript function with the element and returns its result
// converted to a string: Eval("(e) => e.tagName").
func (l *Locator) Eval(function string) string {
	l.p.t.Helper()
	return l.eval(fmt.Sprintf("Eval(%q)", function), function)
}

// Text returns the text of the element, with each run of spaces made one.
func (l *Locator) Text() string {
	l.p.t.Helper()
	return l.eval("Text()", `(e) => e.textContent.replace(/\s+/g, " ").trim()`)
}

// Count returns the number of elements at this moment, without waiting.
func (l *Locator) Count() int {
	l.p.t.Helper()
	v, err := l.p.locators("find(" + quote(l.chain) + ").length")
	if err == nil {
		var n int
		if n, err = strconv.Atoi(v); err == nil {
			return n
		}
	}
	l.p.t.Fatalf("%s.Count(): %v", l, err)
	return 0
}

// ExpectVisible waits until the element is there and visible.
func (l *Locator) ExpectVisible() {
	l.p.t.Helper()
	call := "expect(" + quote(l.chain) + `, "visible")`
	l.p.attempt(l.String()+".ExpectVisible()", false, func() (string, error) {
		obstacle, err := l.p.locators(call)
		if err != nil || obstacle != "" || l.p.layout == nil {
			return obstacle, err
		}
		return l.measure(shown)
	})
}

// ExpectHidden waits until the element is hidden or not there.
func (l *Locator) ExpectHidden() {
	l.p.t.Helper()
	call := "expect(" + quote(l.chain) + `, "hidden")`
	l.p.attempt(l.String()+".ExpectHidden()", false, func() (string, error) {
		obstacle, err := l.p.locators(call)
		if err != nil || obstacle == "" || l.p.layout == nil {
			return obstacle, err
		}
		visible := false
		hindrance, err := l.measure(func(b Box) string { visible = b.Visible; return "" })
		if err != nil || hindrance != "" || visible {
			return obstacle, err
		}
		return "", nil
	})
}

// ExpectEnabled waits until the element is there and not disabled.
func (l *Locator) ExpectEnabled() { l.p.t.Helper(); l.expect("ExpectEnabled()", "enabled", "", "") }

// ExpectDisabled waits until the element is disabled.
func (l *Locator) ExpectDisabled() { l.p.t.Helper(); l.expect("ExpectDisabled()", "disabled", "", "") }

// ExpectChecked waits until a checkbox, radio button or switch is on.
func (l *Locator) ExpectChecked() { l.p.t.Helper(); l.expect("ExpectChecked()", "checked", "", "") }

// ExpectUnchecked waits until a checkbox, radio button or switch is off.
func (l *Locator) ExpectUnchecked() {
	l.p.t.Helper()
	l.expect("ExpectUnchecked()", "unchecked", "", "")
}

// ExpectFocused waits until the element has the focus.
func (l *Locator) ExpectFocused() { l.p.t.Helper(); l.expect("ExpectFocused()", "focused", "", "") }

// ExpectText waits until text is the whole text of the element. Runs of spaces
// count as one.
func (l *Locator) ExpectText(text string) {
	l.p.t.Helper()
	l.expect(fmt.Sprintf("ExpectText(%q)", text), "text", text, "")
}

// ExpectContainsText waits until the element contains text, in the same case.
func (l *Locator) ExpectContainsText(text string) {
	l.p.t.Helper()
	l.expect(fmt.Sprintf("ExpectContainsText(%q)", text), "contained text", text, "")
}

// ExpectValue waits until a form control has a value.
func (l *Locator) ExpectValue(value string) {
	l.p.t.Helper()
	l.expect(fmt.Sprintf("ExpectValue(%q)", value), "value", value, "")
}

// ExpectAttribute waits until an attribute of the element has a value.
func (l *Locator) ExpectAttribute(name, value string) {
	l.p.t.Helper()
	l.expect(fmt.Sprintf("ExpectAttribute(%q, %q)", name, value), "attribute", value, name)
}

// ExpectCount waits until there are n elements.
func (l *Locator) ExpectCount(n int) {
	l.p.t.Helper()
	l.expect(fmt.Sprintf("ExpectCount(%d)", n), "count", strconv.Itoa(n), "")
}

func (l *Locator) expect(method, what, want, name string) {
	l.p.t.Helper()
	call := fmt.Sprintf("expect(%s, %s, %s, %s)", quote(l.chain), quote(what), quote(want), quote(name))
	l.p.attempt(l.String()+"."+method, false, func() (string, error) { return l.p.locators(call) })
}

func (l *Locator) act(method, action string, args ...string) {
	l.p.t.Helper()
	list := quote(append([]string{}, args...))
	call := fmt.Sprintf("act(%s, (target) => __browser.actions.%s(target, ...%s))", quote(l.chain), action, list)
	l.p.attempt(l.String()+"."+method, true, func() (string, error) { return l.try(action, call) })
}

// try does an action unless the layout shows an obstacle.
func (l *Locator) try(action, call string) (obstacle string, err error) {
	if l.p.layout != nil {
		check := shown
		if action == "click" {
			check = clickable
		}
		if obstacle, err := l.measure(check); err != nil || obstacle != "" {
			return obstacle, err
		}
	}
	return l.p.locators(call)
}

// toggle clicks the element unless it is in the state, and waits for the state.
func (l *Locator) toggle(method, state string) {
	l.p.t.Helper()
	chain := quote(l.chain)
	clicked := false
	l.p.attempt(l.String()+"."+method, true, func() (string, error) {
		obstacle, err := l.p.locators(fmt.Sprintf("expect(%s, %q)", chain, state))
		if err != nil || obstacle == "" || clicked {
			return obstacle, err
		}
		hindrance, err := l.try("click", fmt.Sprintf("act(%s, (target) => __browser.actions.click(target))", chain))
		if err != nil || hindrance != "" {
			return hindrance, err
		}
		clicked = true
		return obstacle, nil
	})
}

// eval calls a function with the element once it is there.
func (l *Locator) eval(method, function string) (result string) {
	l.p.t.Helper()
	call := fmt.Sprintf("call(%s, %s)", quote(l.chain), function)
	l.p.attempt(l.String()+"."+method, false, func() (string, error) {
		v, err := l.p.locators(call)
		if err != nil {
			return "", err
		}
		var found bool
		if result, found = strings.CutPrefix(v, "="); !found {
			return v, nil
		}
		return "", nil
	})
	return result
}
