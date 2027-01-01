package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/model"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

// speechModel is one that the user can choose. Only these: each needs its own code to become words (family), and its files
// are checked by their sums. The page reads the title, the note and the languages (program.json).
type speechModel struct {
	Name   string `json:"name"`
	Family string `json:"family"`
	model.Model
}

// speechModels keeps the user's choice in a file and its model on this computer. Before a choice it is the first of list.
type speechModels struct {
	list     []speechModel
	folder   string
	file     string
	library  string
	listener *listen.Listener

	mutex    sync.Mutex
	chosen   speechModel
	stop     context.CancelFunc
	finished chan struct{}
}

var errUnknownModel = errors.New("This version of Calls for Mac does not have that speech model. Download the new version on the page")

// open takes the choice of an earlier time and gets its model ready.
func (m *speechModels) open() {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	m.chosen = m.list[0]
	name, err := os.ReadFile(m.file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("the choice of the speech model is not readable: %v", err)
	}
	if name := strings.TrimSpace(string(name)); name != "" {
		if at := m.find(name); at >= 0 {
			m.chosen = m.list[at]
		} else {
			log.Printf("this version has no speech model %q, so it takes %q", name, m.chosen.Name)
		}
	}
	m.listener.Board.Change(m.show)
	m.fetch()
}

func (m *speechModels) find(name string) int {
	return slices.IndexFunc(m.list, func(s speechModel) bool { return s.Name == name })
}

func (m *speechModels) show(s *listen.State) {
	s.SpeechModel, s.Model = m.chosen.Name, listen.Model{State: listen.ModelLoading}
}

// choose takes another model; not during a call. The model before stays on this computer until the new one is there, so the
// user can go back at once.
func (m *speechModels) choose(name string) error {
	m.mutex.Lock()
	defer m.mutex.Unlock()
	at := m.find(name)
	if at < 0 {
		return errUnknownModel
	}
	if m.chosen.Name == name {
		return nil
	}
	return m.listener.RunIfIdle(func() error {
		if err := replace(m.file, []byte(name)); err != nil {
			return fmt.Errorf("the choice is not saved: %w", err)
		}
		m.stop()
		<-m.finished
		m.chosen = m.list[at]
		m.listener.Board.Change(m.show)
		m.fetch()
		return nil
	})
}

func (m *speechModels) place(s speechModel) string {
	return filepath.Join(m.folder, s.Revision)
}

func (m *speechModels) fetch() {
	ctx, stop := context.WithCancel(context.Background())
	finished := make(chan struct{})
	m.stop, m.finished = stop, finished
	chosen := m.chosen
	go func() {
		defer close(finished)
		defer stop()
		fetchModel(ctx, chosen.Model, m.place(chosen), m.listener.Board, func(s *listen.State) *listen.Model { return &s.Model })
	}()
}

func (m *speechModels) start(ctx context.Context, threads int) (listen.ISpeech, error) {
	m.mutex.Lock()
	chosen := m.chosen
	m.mutex.Unlock()
	return speech.StartWords(ctx, chosen.Family, m.library, m.place(chosen), threads)
}

// fetchModel tries until the model is there or ctx ends; a longer pause after each failure.
func fetchModel(ctx context.Context, m model.Model, folder string, board *listen.Board, of func(*listen.State) *listen.Model) {
	shown := time.Time{}
	for pause := 5 * time.Second; ; pause = min(2*pause, 5*time.Minute) {
		err := m.Fetch(ctx, folder, func(loaded, total int64) {
			if time.Since(shown) < 500*time.Millisecond && loaded < total {
				return
			}
			shown = time.Now()
			board.Change(func(s *listen.State) {
				*of(s) = listen.Model{State: listen.ModelLoading, LoadedBytes: loaded, TotalBytes: total}
			})
		})
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			if err := model.Tidy(folder); err != nil {
				log.Printf("deleting an old model: %v", err)
			}
			board.Change(func(s *listen.State) { of(s).State = listen.ModelReady })
			return
		}
		log.Printf("downloading a model: %v", err)
		board.Change(func(s *listen.State) { of(s).State, of(s).Message = listen.ModelFailed, err.Error() })
		select {
		case <-time.After(pause):
		case <-ctx.Done():
			return
		}
	}
}

// replace writes a file whole or not at all.
func replace(file string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(file+".new", data, 0o600); err != nil {
		return err
	}
	return os.Rename(file+".new", file)
}
