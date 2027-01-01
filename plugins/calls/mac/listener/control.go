package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"slices"
	"sync"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
)

// control is what the page Calls says to this program: directly, on this computer. BB never gets a way to start a recording.
type control struct {
	listener *listen.Listener
	models   *speechModels
	host     string
	allowed  *allowed
}

func (c *control) handler() http.Handler {
	mux := http.NewServeMux()
	// The state now and after each change (server-sent events). Each page sees only the calls of its own BB.
	mux.HandleFunc("GET /state", c.state)
	mux.HandleFunc("POST /start", c.start)
	mux.HandleFunc("POST /speech-model", c.chooseSpeechModel)
	mux.HandleFunc("POST /stop", func(w http.ResponseWriter, r *http.Request) {
		c.listener.StopFrom(r.Header.Get("Origin"), listen.StoppedByUser)
		answer(w, http.StatusOK, "")
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		// The Host check stops a web address that was made to point at this computer.
		if r.Host != c.host || !isPage(origin) {
			answer(w, http.StatusForbidden, "Only a page of BB may ask this program")
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// JSON makes the browser ask first (OPTIONS), so no page can send a form here blindly.
		if kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); r.Method == http.MethodPost && kind != "application/json" {
			answer(w, http.StatusUnsupportedMediaType, "Send JSON")
			return
		}
		// Only Start may show the question of the program.
		if r.URL.Path != "/start" && !c.allowed.has(origin) {
			answer(w, http.StatusForbidden, notAllowed)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

const notAllowed = "not allowed yet: Start asks the user"

var (
	errRefused   = errors.New("You did not allow this page to record. Quit Calls and open it again, and it asks once more")
	errAskingNow = errors.New("Calls for Mac still asks if a page may record. Answer it, then press Start call again")
)

func isPage(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && u.Host != "" && (u.Scheme == "https" || u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost"))
}

func answer(w http.ResponseWriter, status int, problem string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{problem})
}

func (c *control) start(w http.ResponseWriter, r *http.Request) {
	var wanted struct {
		CallID string `json:"callId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&wanted); err != nil || wanted.CallID == "" {
		answer(w, http.StatusBadRequest, "No call was named")
		return
	}
	origin := r.Header.Get("Origin")
	if err := c.allowed.ask(origin); err != nil {
		answer(w, http.StatusForbidden, err.Error())
		return
	}
	// The user pressed Stop, or closed the page, while the question was open.
	if r.Context().Err() != nil {
		return
	}
	if err := c.listener.Start(bb.NewServer(origin), wanted.CallID); err != nil {
		answer(w, http.StatusConflict, err.Error())
		return
	}
	answer(w, http.StatusOK, "")
}

func (c *control) chooseSpeechModel(w http.ResponseWriter, r *http.Request) {
	var wanted struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&wanted); err != nil {
		answer(w, http.StatusBadRequest, "No speech model was named")
		return
	}
	if err := c.models.choose(wanted.Name); err != nil {
		answer(w, http.StatusConflict, err.Error())
		return
	}
	answer(w, http.StatusOK, "")
}

func (c *control) state(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	changed, stop := c.listener.Board.Watch()
	defer stop()
	for {
		data, err := json.Marshal(c.listener.Board.State().SeenFrom(r.Header.Get("Origin")))
		if err != nil {
			log.Print(err)
			return
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", data); err != nil {
			return
		}
		if err := http.NewResponseController(w).Flush(); err != nil {
			return
		}
		select {
		case <-changed:
		case <-r.Context().Done():
			return
		}
	}
}

// allowed are the pages that the user lets record, kept in a file.
type allowed struct {
	file  string
	asks  func(origin string) bool
	mutex sync.Mutex
	pages []string
	// asking: one question at a time, so no page can cover the screen with them. refused holds until the program starts again.
	asking  sync.Mutex
	refused []string
}

func openAllowed(file string, asks func(origin string) bool) (*allowed, error) {
	a := &allowed{file: file, asks: asks}
	data, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return a, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &a.pages); err != nil {
		// Asking again costs one click; a program that does not start costs the call.
		log.Printf("the allowed pages are not readable, so each is asked for again: %v", err)
		a.pages = nil
	}
	return a, nil
}

func (a *allowed) has(origin string) bool {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	return slices.Contains(a.pages, origin)
}

func (a *allowed) ask(origin string) error {
	if a.has(origin) {
		return nil
	}
	if !a.asking.TryLock() {
		return errAskingNow
	}
	defer a.asking.Unlock()
	if slices.Contains(a.refused, origin) {
		return errRefused
	}
	if !a.asks(origin) {
		a.refused = append(a.refused, origin)
		return errRefused
	}
	a.mutex.Lock()
	defer a.mutex.Unlock()
	a.pages = append(a.pages, origin)
	data, err := json.Marshal(a.pages)
	if err == nil {
		err = replace(a.file, data)
	}
	if err != nil {
		log.Printf("the allowed page is not saved and is asked for again next time: %v", err)
	}
	return nil
}
