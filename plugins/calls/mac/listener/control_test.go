package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
)

const page = "https://bb.example:7000"

func ask(t *testing.T, c *control, method, path, host, origin, kind string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, "http://"+host+path, strings.NewReader(`{"callId":"one"}`))
	r.Header.Set("Origin", origin)
	r.Header.Set("Content-Type", kind)
	w := httptest.NewRecorder()
	c.handler().ServeHTTP(w, r)
	return w
}

func TestOnlyAnAllowedPageRecords(t *testing.T) {
	asked, says := 0, false
	pages, err := openAllowed(filepath.Join(t.TempDir(), "new", "pages.json"), func(string) bool { asked++; return says })
	if err != nil {
		t.Fatal(err)
	}
	const host = "127.0.0.1:1"
	// The model is not there, so an allowed Start ends with 409 and records nothing.
	c := &control{listener: &listen.Listener{Board: listen.NewBoard("1")}, host: host, allowed: pages}
	for _, wrong := range []struct{ host, origin, kind string }{
		{"evil.example:1", page, "application/json"}, {host, "", "application/json"}, {host, "null", "application/json"}, {host, "http://evil.example", "application/json"}, {host, page, "text/plain"},
	} {
		if w := ask(t, c, "POST", "/start", wrong.host, wrong.origin, wrong.kind); w.Code < 400 || asked != 0 {
			t.Errorf("%v: %d, asked %d times", wrong, w.Code, asked)
		}
	}
	if w := ask(t, c, "GET", "/state", host, page, ""); w.Code != 403 || !strings.Contains(w.Body.String(), notAllowed) || asked != 0 {
		t.Error("a page that is not allowed reads the call")
	}
	for range 2 {
		if w := ask(t, c, "POST", "/start", host, page, "application/json"); w.Code != 403 || asked != 1 {
			t.Errorf("after No: %d, asked %d times", w.Code, asked)
		}
	}
	says = true
	if c.allowed, err = openAllowed(pages.file, pages.asks); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if w := ask(t, c, "POST", "/start", host, page, "application/json"); w.Code != 409 || asked != 2 {
			t.Errorf("after Allow: %d %s, asked %d times", w.Code, w.Body, asked)
		}
	}
	again, err := openAllowed(pages.file, nil)
	if err != nil || !again.has(page) || again.has("https://other.example") {
		t.Error("the answer is not kept")
	}
}

func TestStateComesWithEachChange(t *testing.T) {
	board := listen.NewBoard("1.2.3")
	c := &control{listener: &listen.Listener{Board: board}, allowed: &allowed{pages: []string{page}}}
	server := httptest.NewServer(c.handler())
	defer server.Close()
	c.host = strings.TrimPrefix(server.URL, "http://")
	r, _ := http.NewRequestWithContext(t.Context(), "GET", server.URL+"/state", nil)
	r.Header.Set("Origin", page)
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.Header.Get("Access-Control-Allow-Origin") != page {
		t.Error("the browser would refuse the answer")
	}
	lines := bufio.NewReader(response.Body)
	read := func() (s listen.State) {
		line, err := lines.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if _, err := lines.ReadString('\n'); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &s); err != nil {
			t.Fatalf("%v: %s", err, line)
		}
		return s
	}
	if s := read(); s.Version != "1.2.3" || s.Phase != listen.Idle {
		t.Errorf("%+v", s)
	}
	// The call of another BB: this page learns nothing of it.
	board.Change(func(s *listen.State) { s.Origin, s.CallID, s.Error = "https://other.example", "secret", "secret" })
	if s := read(); s.CallID != "" || s.Error != "" {
		t.Errorf("%+v", s)
	}
	time.AfterFunc(10*time.Millisecond, func() { board.Change(func(s *listen.State) { s.Origin, s.Error = page, "gone" }) })
	if s := read(); s.Error != "gone" {
		t.Errorf("%+v", s)
	}
}

func TestStopWhileTheProgramAsks(t *testing.T) {
	open, answered := make(chan struct{}), make(chan struct{})
	pages, err := openAllowed(filepath.Join(t.TempDir(), "pages.json"), func(string) bool { close(open); <-answered; return true })
	if err != nil {
		t.Fatal(err)
	}
	board := listen.NewBoard("1")
	board.Change(func(s *listen.State) { s.Model.State = listen.ModelReady })
	// A Start that reached the listener would need its sound and break the test.
	c := &control{listener: &listen.Listener{Board: board}, host: "127.0.0.1:1", allowed: pages}
	ctx, stop := context.WithCancel(t.Context())
	r := httptest.NewRequestWithContext(ctx, "POST", "http://127.0.0.1:1/start", strings.NewReader(`{"callId":"one"}`))
	r.Header.Set("Origin", page)
	r.Header.Set("Content-Type", "application/json")
	done := make(chan struct{})
	go func() { defer close(done); c.handler().ServeHTTP(httptest.NewRecorder(), r) }()
	<-open
	if w := ask(t, c, "POST", "/start", "127.0.0.1:1", page, "application/json"); w.Code != 403 || !strings.Contains(w.Body.String(), "still asks") {
		t.Errorf("a second Start: %d %s", w.Code, w.Body)
	}
	stop()
	close(answered)
	<-done
	if board.State().Phase != listen.Idle {
		t.Error("a recording starts after Stop")
	}
	if !pages.has(page) {
		t.Error("the user's answer is lost")
	}
}

func TestADamagedListOfPagesIsAskedForAgain(t *testing.T) {
	file := filepath.Join(t.TempDir(), "pages.json")
	if err := os.WriteFile(file, []byte(`["https://b`), 0o600); err != nil {
		t.Fatal(err)
	}
	if pages, err := openAllowed(file, nil); err != nil || len(pages.pages) != 0 {
		t.Error(err)
	}
}
