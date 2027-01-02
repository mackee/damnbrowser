package damntest_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/mackee/damnbrowser/damntest"
)

// newApp returns the app under test: a page that gets its items from an API.
func newApp() http.Handler {
	var mu sync.Mutex
	items := []string{"Bread"}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, `<!DOCTYPE html>
<title>Shopping</title>
<form><label>Item <input name="item"></label> <button>Add</button></form>
<ul></ul>
<script>
	const show = async (response) => {
		const items = await (await response).json();
		document.querySelector("ul").replaceChildren(...items.map((item) => {
			const li = document.createElement("li");
			li.textContent = item;
			return li;
		}));
	};
	document.querySelector("form").addEventListener("submit", (event) => {
		event.preventDefault();
		show(fetch("/api/items", { method: "POST", body: event.target.item.value }));
	});
	show(fetch("/api/items"));
</script>`)
	})
	mux.HandleFunc("/api/items", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == http.MethodPost {
			item, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			items = append(items, string(item))
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(items)
	})
	return mux
}

// testShopping is a test like any other. Call yours TestShopping, so that go
// test runs it.
func testShopping(t *testing.T) {
	t.Parallel()

	// The server stops when the test ends, and a panic in a handler fails the test.
	server := httptest.NewTestServer(t, newApp())
	client := server.Client()
	// Through this transport, all requests reach the server, without a port and
	// whatever their host is.
	page := damntest.Config{Transport: client.Transport}.Open(t, "https://shop.example.com/")
	items := page.GetByRole("listitem")
	items.ExpectCount(1)

	page.GetByLabel("Item").Fill("Milk")
	page.GetByRole("button", "Add").Click()
	items.ExpectCount(2)
	items.Last().ExpectText("Milk")
}

// A test of a page and the API behind it, with a server of its own.
func Example() {
	_ = testShopping
}
