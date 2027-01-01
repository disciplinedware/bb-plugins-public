// Package listen records a call from Start to Stop, turns it into text and hands each line to BB.
package listen

import (
	"maps"
	"slices"
	"sync"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
)

type Phase string

const (
	Idle      Phase = "idle"
	Starting  Phase = "starting"
	Listening Phase = "listening"
	Stopping  Phase = "stopping"
)

// Speakers, as contract.ts names them.
const (
	User = "user"
	Them = "them"
)

type ModelState string

const (
	ModelLoading ModelState = "loading"
	ModelReady   ModelState = "ready"
	ModelFailed  ModelState = "failed"
)

// Model is how the files of a model stand on this computer.
type Model struct {
	State       ModelState `json:"state"`
	LoadedBytes int64      `json:"loadedBytes"`
	TotalBytes  int64      `json:"totalBytes"`
	Message     string     `json:"message"`
}

// State is what the page Calls shows; listener/program.ts reads it. An empty text: nothing to say.
type State struct {
	Version string `json:"version"`
	// SpeechModel is the name of the one the user chose; Model is how it stands.
	SpeechModel string `json:"speechModel"`
	Model       Model  `json:"model"`
	// Voices is the model that tells people apart. Listening does not wait for it.
	Voices Model `json:"voices"`
	// PeopleLost: telling people apart failed in this time of listening; the next Start tries it again.
	PeopleLost bool  `json:"peopleLost"`
	Phase      Phase `json:"phase"`
	// Origin is the address of the BB whose page started the last time of listening: SeenFrom.
	Origin string `json:"-"`
	// CallID and StretchID are of the last time of listening.
	CallID    string  `json:"callId"`
	StretchID string  `json:"stretchId"`
	StartedAt float64 `json:"startedAt"`
	// CallSound: the sound of the Mac, so of the others, is recorded too.
	CallSound        bool   `json:"callSound"`
	CallSoundProblem string `json:"callSoundProblem"`
	// CallSoundHeard: it was not silent all the time. macOS gives silence when the user did not allow it.
	CallSoundHeard bool `json:"callSoundHeard"`
	// SoundLost: the microphone gives nothing at the moment.
	SoundLost bool `json:"soundLost"`
	// Speaking: who says a phrase right now, so it has no text yet.
	Speaking map[string]bool `json:"speaking"`
	// Lines are the last ones, so the page shows a line before the server has it.
	Lines []bb.Line `json:"lines"`
	// Waiting phrases have no text yet.
	Waiting int `json:"waiting"`
	// Unsaved lines were not taken by the server for a while. They are lost when the program ends. Here they are of every BB; SeenFrom counts those of one.
	Unsaved    int    `json:"unsaved"`
	UnsavedWhy string `json:"unsavedWhy"`
	Error      string `json:"error"`
	// Undelivered lines were refused for good; it has their words, so the user can still copy them.
	Undelivered string `json:"undelivered"`
	// left is what each BB, by its address, did not take of its calls.
	left map[string]left
}

type left struct {
	unsaved int
	why     string
	// refused tells of lines that this BB never took, until its next Start.
	refused string
}

// SeenFrom is what a page of the BB at origin may know: of a call of another BB nothing, only how the program itself stands.
func (s State) SeenFrom(origin string) State {
	if s.Origin != origin {
		s = State{Version: s.Version, SpeechModel: s.SpeechModel, Model: s.Model, Voices: s.Voices, Phase: Idle, Speaking: map[string]bool{}, Lines: []bb.Line{}, left: s.left}
	}
	own := s.left[origin]
	s.Unsaved, s.UnsavedWhy = own.unsaved, own.why
	s.Undelivered = own.refused
	return s
}

// Board holds the state and tells those who watch it of each change.
type Board struct {
	mutex    sync.Mutex
	state    State
	watchers map[chan struct{}]bool
}

func NewBoard(version string) *Board {
	return &Board{state: State{Version: version, Phase: Idle, Model: Model{State: ModelLoading}, Voices: Model{State: ModelLoading}, Speaking: map[string]bool{}, Lines: []bb.Line{}, left: map[string]left{}}, watchers: map[chan struct{}]bool{}}
}

// State is a copy that nobody changes.
func (b *Board) State() State {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	state := b.state
	state.Lines = slices.Clone(state.Lines)
	state.Speaking = maps.Clone(state.Speaking)
	state.left = maps.Clone(state.left)
	return state
}

func (b *Board) Change(change func(*State)) {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	change(&b.state)
	for watcher := range b.watchers {
		select {
		case watcher <- struct{}{}:
		default: // It has not read the last change yet and will see this one too.
		}
	}
}

// Wait returns when the state is as wanted.
func (b *Board) Wait(wanted func(State) bool) {
	changed, stop := b.Watch()
	defer stop()
	for !wanted(b.State()) {
		<-changed
	}
}

// Watch gives a signal after changes, until stop.
func (b *Board) Watch() (changed <-chan struct{}, stop func()) {
	watcher := make(chan struct{}, 1)
	b.mutex.Lock()
	defer b.mutex.Unlock()
	b.watchers[watcher] = true
	return watcher, func() {
		b.mutex.Lock()
		defer b.mutex.Unlock()
		delete(b.watchers, watcher)
	}
}
