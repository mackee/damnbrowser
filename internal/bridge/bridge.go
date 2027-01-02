// Package bridge gives the package damntest access to what damnbrowser does not
// export. damnbrowser sets the functions, as it cannot be imported here.
package bridge

import "time"

// Attempt drives a *damnbrowser.Page until try returns no obstacle, and returns
// the last obstacle if that does not happen within maxWait. It is acting if try
// does what a user does.
var Attempt func(page any, acting bool, maxWait time.Duration, try func() (obstacle string, err error)) (string, error)
