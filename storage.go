package damnbrowser

import (
	"encoding/json"
	"maps"
	"net"
	"net/url"
	"slices"
	"strings"
	"sync"

	spidermonkey "github.com/goccy/go-spidermonkey"
	"golang.org/x/net/idna"
)

// storageQuota limits the keys and values of an origin in UTF-16 units, as
// QUOTA in js/src/storage.ts does for sessionStorage.
const storageQuota = 5 << 20

// LocalStorage keeps the localStorage of pages, separately for each origin. Set
// Browser.LocalStorage to share one between pages, which see each other's
// changes at once. Many single-page apps keep their login there.
//
// It can be saved with encoding/json and loaded again. Protect the data like a
// password.
//
// The zero value is empty. It is safe for concurrent use and must not be copied.
type LocalStorage struct {
	mu      sync.Mutex
	origins map[string]*area
}

// NewLocalStorage returns an empty storage.
func NewLocalStorage() *LocalStorage { return &LocalStorage{} }

// area is the storage of an origin. Its keys and values have the form that
// encode in js/src/storage.ts gives them: "s" and the string, or "j" and the
// string as JSON if it has characters that do not survive the way to Go.
type area struct {
	items map[string]item
	// order has the keys by age, or is nil if it has to be computed.
	order []string
	size  int
	last  int
}

type item struct {
	value  string
	number int // grows with each new key
}

// units returns the length of a stored string in UTF-16 units.
func units(s string) int {
	n := -1 // the mark
	for _, r := range s {
		if n++; r > 0xffff {
			n++
		}
	}
	return n
}

// set reports false if there is no room.
func (a *area) set(key, value string) bool {
	old, ok := a.items[key]
	size := a.size + units(value)
	if ok {
		size -= units(old.value)
	} else {
		size += units(key)
	}
	if size > storageQuota {
		return false
	}
	a.size = size
	if !ok {
		a.last++
		old.number = a.last
		if len(a.items) == len(a.order) {
			a.order = append(a.order, key)
		}
	}
	if a.items == nil {
		a.items = map[string]item{}
	}
	a.items[key] = item{value, old.number}
	return true
}

func (a *area) remove(key string) {
	if old, ok := a.items[key]; ok {
		delete(a.items, key)
		a.size -= units(key) + units(old.value)
		a.order = nil
	}
}

func (a *area) keys() []string {
	if len(a.order) != len(a.items) {
		a.order = slices.SortedFunc(maps.Keys(a.items), func(x, y string) int { return a.items[x].number - a.items[y].number })
	}
	return a.order
}

// call does what a page asks for. Host.local in js/src/page.ts describes the
// operations.
func (s *LocalStorage) call(origin string, args []spidermonkey.Value) (spidermonkey.Value, error) {
	text := func(i int) string { return args[i].String() }
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.origins[origin]
	if a == nil {
		a = &area{}
	}
	switch text(0) {
	case "get":
		if i, ok := a.items[text(1)]; ok {
			return spidermonkey.ValueOf(i.value), nil
		}
	case "set":
		ok := a.set(text(1), text(2))
		if ok {
			s.put(origin, a)
		}
		return spidermonkey.ValueOf(ok), nil
	case "remove":
		a.remove(text(1))
	case "clear":
		delete(s.origins, origin)
	case "size":
		return spidermonkey.ValueOf(len(a.items)), nil
	case "key":
		if i := args[1].Float(); i < float64(len(a.items)) {
			return spidermonkey.ValueOf(a.keys()[int(i)]), nil
		}
	case "keys":
		list, err := json.Marshal(append([]string{}, a.keys()...))
		return spidermonkey.ValueOf(string(list)), err
	}
	return spidermonkey.Null(), nil
}

func (s *LocalStorage) put(origin string, a *area) {
	if s.origins == nil {
		s.origins = map[string]*area{}
	}
	s.origins[origin] = a
}

type savedStorage struct {
	Origins []savedOrigin `json:"origins"`
}

type savedOrigin struct {
	Origin string      `json:"origin"`
	Items  []savedItem `json:"items"`
}

type savedItem struct {
	Key   string `json:"key"`
	Value string `json:"value"`
	// These are set if the string is given as JSON, because it has a NUL or is
	// not valid Unicode.
	KeyIsJSON   bool `json:"keyIsJSON,omitempty"`
	ValueIsJSON bool `json:"valueIsJSON,omitempty"`
}

// MarshalJSON returns the items of all origins.
func (s *LocalStorage) MarshalJSON() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	saved := savedStorage{Origins: []savedOrigin{}}
	for _, origin := range slices.Sorted(maps.Keys(s.origins)) {
		a := s.origins[origin]
		o := savedOrigin{Origin: origin, Items: []savedItem{}}
		for _, key := range a.keys() {
			value := a.items[key].value
			o.Items = append(o.Items, savedItem{key[1:], value[1:], key[0] == 'j', value[0] == 'j'})
		}
		if len(o.Items) > 0 {
			saved.Origins = append(saved.Origins, o)
		}
	}
	return json.Marshal(saved)
}

// UnmarshalJSON replaces the items of all origins. It leaves out what a page
// could not have stored.
func (s *LocalStorage) UnmarshalJSON(data []byte) error {
	var saved savedStorage
	if err := json.Unmarshal(data, &saved); err != nil {
		return err
	}
	stored := func(s string, isJSON bool) (string, bool) {
		if isJSON {
			return "j" + s, strings.HasPrefix(s, `"`) && json.Valid([]byte(s))
		}
		return "s" + s, !strings.Contains(s, "\x00")
	}
	var loaded LocalStorage
	for _, o := range saved.Origins {
		u, err := url.Parse(o.Origin)
		if err != nil || u.Host == "" {
			continue
		}
		origin := storageKey(u)
		a := loaded.origins[origin]
		if a == nil {
			a = &area{}
			loaded.put(origin, a)
		}
		for _, i := range o.Items {
			key, ok := stored(i.Key, i.KeyIsJSON)
			value, ok2 := stored(i.Value, i.ValueIsJSON)
			if ok && ok2 {
				a.set(key, value)
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.origins = loaded.origins
	return nil
}

// storageKey returns the origin of a URL in the form that all its spellings
// share.
func storageKey(u *url.URL) string {
	host := u.Hostname()
	if ascii, err := idna.Punycode.ToASCII(host); err == nil {
		host = ascii
	}
	host = strings.ToLower(host)
	switch p := port(u); {
	case p != port(&url.URL{Scheme: u.Scheme}):
		host = net.JoinHostPort(host, p)
	case strings.Contains(host, ":"):
		host = "[" + host + "]"
	}
	return u.Scheme + "://" + host
}
