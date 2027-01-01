package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/model"
)

// smallModels are two models of a few bytes. The second one downloads only after let is closed.
func smallModels(t *testing.T, folder string, let chan struct{}) *speechModels {
	t.Helper()
	downloads := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/two/") {
			select {
			case <-let:
			case <-r.Context().Done():
				return
			}
		}
		_, _ = w.Write([]byte(r.URL.Path))
	}))
	t.Cleanup(downloads.Close)
	var list []speechModel
	for i, name := range []string{"one", "two"} {
		sum := sha256.Sum256([]byte("/" + name + "/words"))
		list = append(list, speechModel{Name: name, Family: name, Model: model.Model{
			Address: downloads.URL + "/" + name + "/", Revision: strings.Repeat(string(rune('a'+i)), 40),
			Files: []model.File{{Name: "words", Bytes: int64(len("/" + name + "/words")), SHA256: hex.EncodeToString(sum[:])}},
		}})
	}
	m := &speechModels{list: list, folder: filepath.Join(folder, "model"), file: filepath.Join(folder, "speech-model"), listener: &listen.Listener{Board: listen.NewBoard("1"), Sound: noSound{}, FirstAnswer: time.Minute}}
	m.open()
	t.Cleanup(func() { m.stop(); <-m.finished })
	return m
}

func (m *speechModels) ready(t *testing.T, name string) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		m.listener.Board.Wait(func(s listen.State) bool { return s.SpeechModel == name && s.Model.State == listen.ModelReady })
		close(done)
	}()
	select {
	case <-done:
	case <-t.Context().Done():
		t.Fatalf("%s is not ready: %+v", name, m.listener.Board.State())
	}
}

func (m *speechModels) there(at int) bool {
	_, err := os.Stat(filepath.Join(m.place(m.list[at]), "words"))
	return err == nil
}

func TestTheChosenModelTakesThePlaceOfTheOther(t *testing.T) {
	folder, let := t.TempDir(), make(chan struct{})
	m := smallModels(t, folder, let)
	m.ready(t, "one")
	if err := m.choose("three"); err == nil {
		t.Error("a model that this program does not know is taken")
	}
	if err := m.choose("two"); err != nil {
		t.Fatal(err)
	}
	if s := m.listener.Board.State(); s.SpeechModel != "two" || s.Model.State != listen.ModelLoading || !m.there(0) {
		t.Errorf("while the second one downloads: %+v, the first is there: %t", s, m.there(0))
	}
	// Back in the middle of the download: the first one is still on this computer.
	if err := m.choose("one"); err != nil {
		t.Fatal(err)
	}
	m.ready(t, "one")
	close(let)
	if err := m.choose("two"); err != nil {
		t.Fatal(err)
	}
	m.ready(t, "two")
	if m.there(0) || !m.there(1) {
		t.Errorf("on this computer: first %t, second %t", m.there(0), m.there(1))
	}
	again := smallModels(t, folder, let)
	again.ready(t, "two")
}

// noSound never opens, so a call stays in its beginning until Stop.
type noSound struct{}

func (noSound) OpenMicrophone(ctx context.Context, _ func([]float32, int)) (listen.IStream, error) {
	<-ctx.Done()
	return nil, context.Cause(ctx)
}
func (n noSound) OpenCallSound(ctx context.Context, out func([]float32, int)) (listen.IStream, error) {
	return n.OpenMicrophone(ctx, out)
}
func (noSound) KeepAwake() func() { return func() {} }

// slowBB answers nothing until the call stops.
type slowBB struct{ listen.IServer }

func (slowBB) Address() string { return page }
func (slowBB) Settings(ctx context.Context) (bb.Settings, error) {
	<-ctx.Done()
	return bb.Settings{}, context.Cause(ctx)
}

func TestNoChangeOfTheModelDuringACall(t *testing.T) {
	let := make(chan struct{})
	close(let)
	m := smallModels(t, t.TempDir(), let)
	m.ready(t, "one")
	c := &control{listener: m.listener, models: m, host: "127.0.0.1:1", allowed: &allowed{pages: []string{page}}}
	choose := func(origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "http://127.0.0.1:1/speech-model", strings.NewReader(`{"name":"two"}`))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		c.handler().ServeHTTP(w, r)
		return w
	}
	if w := choose("https://other.example"); w.Code != http.StatusForbidden {
		t.Errorf("a page that is not allowed changes the model: %d", w.Code)
	}
	if err := m.listener.Start(slowBB{}, "a call"); err != nil {
		t.Fatal(err)
	}
	if w := choose(page); w.Code != http.StatusConflict || m.listener.Board.State().SpeechModel != "one" {
		t.Errorf("during a call: %d %s", w.Code, w.Body)
	}
	m.listener.Stop(listen.StoppedByUser)
	m.listener.Board.Wait(func(s listen.State) bool { return s.Phase == listen.Idle })
	if w := choose(page); w.Code != http.StatusOK {
		t.Errorf("after the call: %d %s", w.Code, w.Body)
	}
	m.ready(t, "two")
}

func TestTheProgramKnowsItsModels(t *testing.T) {
	for _, m := range readProgram().SpeechModels {
		if m.Name == "" || m.Family != "gigaam" && m.Family != "parakeet" || len(m.Revision) != 40 || !strings.Contains(m.Address, m.Revision) || len(m.Files) != 4 {
			t.Errorf("%+v", m)
		}
	}
}
