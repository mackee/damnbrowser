package damnbrowser

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	spidermonkey "github.com/goccy/go-spidermonkey"
	"pgregory.net/rapid"
)

// ask makes a call as a page does.
func ask(t interface{ Fatal(args ...any) }, s *LocalStorage, origin string, args ...any) string {
	values := []spidermonkey.Value{}
	for _, a := range args {
		values = append(values, spidermonkey.ValueOf(a))
	}
	v, err := s.call(origin, values)
	if err != nil {
		t.Fatal(err)
	}
	return v.String()
}

func TestLocalStorageModel(t *testing.T) {
	const origin = "https://example.com"
	rapid.Check(t, func(t *rapid.T) {
		s := NewLocalStorage()
		var keys []string // in order
		values := map[string]string{}
		word := rapid.SampledFrom([]string{"s", "sa", "sb", "sé😀", `j"\ud83d"`, "s<&>", `j"\u0000"`})
		for range rapid.IntRange(1, 25).Draw(t, "steps") {
			key := word.Draw(t, "key")
			switch rapid.SampledFrom([]string{"set", "set", "remove", "clear", "key", "save"}).Draw(t, "operation") {
			case "set":
				values[key] = word.Draw(t, "value")
				if !slices.Contains(keys, key) {
					keys = append(keys, key)
				}
				if got := ask(t, s, origin, "set", key, values[key]); got != "true" {
					t.Fatalf("set returns %s", got)
				}
			case "remove":
				ask(t, s, origin, "remove", key)
				delete(values, key)
				keys = slices.DeleteFunc(keys, func(k string) bool { return k == key })
			case "clear":
				ask(t, s, origin, "clear")
				keys, values = nil, map[string]string{}
			case "key":
				for i, k := range append(slices.Clone(keys), "null") {
					if got := ask(t, s, origin, "key", i); got != k {
						t.Fatalf("key %d is %q, want %q", i, got, k)
					}
				}
			case "save":
				data, err := json.Marshal(s)
				if err != nil {
					t.Fatal(err)
				}
				s = NewLocalStorage()
				if err := json.Unmarshal(data, s); err != nil {
					t.Fatal(err)
				}
			}
			want := "null"
			if v, ok := values[key]; ok {
				want = v
			}
			if got := ask(t, s, origin, "get", key); got != want {
				t.Fatalf("get %q is %q, want %q", key, got, want)
			}
			if got := ask(t, s, origin, "size"); got != fmt.Sprint(len(keys)) {
				t.Fatalf("size is %s, want %d", got, len(keys))
			}
			var list []string
			if err := json.Unmarshal([]byte(ask(t, s, origin, "keys")), &list); err != nil || !slices.Equal(list, keys) {
				t.Fatalf("keys are %q, want %q, error %v", list, keys, err)
			}
			size := 0
			for k, v := range values {
				size += units(k) + units(v)
			}
			if a := s.origins[origin]; a != nil && a.size != size {
				t.Fatalf("the size is %d, want %d", a.size, size)
			}
		}
		if got := ask(t, s, "https://other.com", "size"); got != "0" {
			t.Fatalf("another origin has %s items", got)
		}
	})
}

func TestLocalStorageQuota(t *testing.T) {
	s := NewLocalStorage()
	set := func(origin, key, value string) string { return ask(t, s, origin, "set", "s"+key, "s"+value) }
	// Each of these is 1 unit long, but takes 3 bytes.
	if got := set("a", "ab", strings.Repeat("あ", storageQuota-2)); got != "true" {
		t.Error("the storage cannot be filled")
	}
	if set("a", "c", "") != "false" || set("a", "ab", strings.Repeat("x", storageQuota-1)) != "false" {
		t.Error("the quota is exceeded")
	}
	if set("b", "c", "") != "true" || set("a", "ab", strings.Repeat("😀", storageQuota/2-1)) != "true" || set("a", "c", "") != "false" {
		t.Error("wrong count")
	}
	ask(t, s, "a", "remove", "sab")
	if set("a", "c", "x") != "true" {
		t.Error("a removed item takes up room")
	}
}

func TestLocalStorageSaves(t *testing.T) {
	if data, err := json.Marshal(NewLocalStorage()); err != nil || string(data) != `{"origins":[]}` {
		t.Errorf("an empty storage is %s, error %v", data, err)
	}
	var s LocalStorage
	const saved = `{"origins":[
		{"origin":"https://EXAMPLE.com:443/x","items":[{"key":"b","value":"1"},{"key":"a","value":"\"\\ud83d\"","valueIsJSON":true},
			{"key":"bad","value":"1","valueIsJSON":true},{"key":"\"","value":"1","keyIsJSON":true},{"key":"c","value":"\u0000"}]},
		{"origin":"https://example.com","items":[{"key":"b","value":"2"}]},
		{"origin":"","items":[{"key":"b","value":"2"}]},{"origin":"https://%zz","items":[{"key":"b","value":"2"}]},
		{"origin":"http://example.com","items":[]}]}`
	if err := json.Unmarshal([]byte(saved), &s); err != nil {
		t.Fatal(err)
	}
	const want = `{"origins":[{"origin":"https://example.com","items":[{"key":"b","value":"2"},{"key":"a","value":"\"\\ud83d\"","valueIsJSON":true}]}]}`
	for range 2 {
		if data, err := json.Marshal(&s); err != nil || string(data) != want {
			t.Errorf("got %s, error %v", data, err)
		}
		// An error leaves the storage alone.
		if err := json.Unmarshal([]byte(`{"origins":1}`), &s); err == nil {
			t.Error("a wrong type is accepted")
		}
	}
}

func TestStorageKey(t *testing.T) {
	for u, want := range map[string]string{
		"https://Example.com/a?b#c": "https://example.com", "https://example.com:443": "https://example.com", "http://example.com:443": "http://example.com:443",
		"https://me:pw@example.com": "https://example.com", "http://example.com:80": "http://example.com", "https://日本語.jp": "https://xn--wgv71a119e.jp",
		"http://[::1]/": "http://[::1]", "http://[::1]:8080/": "http://[::1]:8080", "https://www.example.com": "https://www.example.com",
	} {
		if got := storageKey(parseURL(t, u)); got != want {
			t.Errorf("storageKey(%s) = %s, want %s", u, got, want)
		}
	}
}

func TestLocalStorageConcurrently(t *testing.T) {
	s := NewLocalStorage()
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			for n := range 100 {
				ask(t, s, "https://example.com", "set", fmt.Sprintf("s%d", i), fmt.Sprintf("s%d", n))
				ask(t, s, "https://example.com", "keys")
				if data, err := json.Marshal(s); err != nil || json.Unmarshal(data, NewLocalStorage()) != nil {
					t.Error("cannot save and load", err)
				}
			}
		})
	}
	wg.Wait()
	if got := ask(t, s, "https://example.com", "size"); got != "8" {
		t.Errorf("%s items", got)
	}
}

func TestLocalStorageIsShared(t *testing.T) {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<script>addEventListener("pagehide", () => { localStorage.left = "1"; })</script>`)
	})
	srv, other := httptest.NewServer(h), httptest.NewServer(h)
	defer srv.Close()
	defer other.Close()
	open := func(b *Browser, u string) *Page {
		t.Helper()
		p, err := b.Open(t.Context(), u)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(p.Close)
		return p
	}
	want := func(p *Page, src, want string) {
		t.Helper()
		if got, err := p.Eval(src); err != nil || got != want {
			t.Errorf("%s = %q, want %q, error %v", src, got, want, err)
		}
	}
	alone := &Browser{AllowPrivateNetwork: true}
	want(open(alone, srv.URL), "localStorage.token = '1'", "1")
	want(open(alone, srv.URL), "localStorage.length", "0")

	b := &Browser{AllowPrivateNetwork: true, LocalStorage: NewLocalStorage()}
	first, second := open(b, srv.URL), open(b, srv.URL+"/x")
	want(first, "localStorage.token = '1'; sessionStorage.s = '1'; localStorage.token", "1")
	want(second, "localStorage.token + sessionStorage.length", "10")
	want(second, "localStorage.token = '2'", "2")
	// The first page must not bring its old value back when it leaves.
	if err := first.Goto(srv.URL + "/y"); err != nil {
		t.Fatal(err)
	}
	want(second, "[localStorage.token, localStorage.left, Object.keys(localStorage)].join()", "2,1,token,left")
	want(first, "sessionStorage.s", "1")
	want(open(b, other.URL), "localStorage.length", "0")

	// Any string survives in the engine and in the file.
	const text = `const text = ["", "\0", "a\0b", "j", "é😀", "\ud83d", "\ude00\ud83d", '"<\\', "a\u2028\n"]; `
	want(first, "{ "+text+"for (const s of text) localStorage.setItem(s, s) } 0", "0")
	data, err := json.Marshal(b.LocalStorage)
	if err != nil {
		t.Fatal(err)
	}
	var restored LocalStorage
	if err := json.Unmarshal(data, &restored); err != nil {
		t.Fatal(err)
	}
	for _, p := range []*Page{second, open(&Browser{AllowPrivateNetwork: true, LocalStorage: &restored}, srv.URL)} {
		want(p, "{ "+text+`text.every((s, i) => localStorage.getItem(s) === s && localStorage.key(i + 2) === s) && Object.keys(localStorage).length === text.length + 2 }`, "true")
	}
	want(first, `let name; try { localStorage.big = "x".repeat(6 << 20) } catch (e) { name = e.name } name`, "QuotaExceededError")
	want(first, "typeof __browser_local", "undefined")
}
