package listen

import (
	"context"
	"errors"
	"math"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/audio"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

type fakeServer struct {
	mutex sync.Mutex
	// away: no answer comes; refuses: BB answers no.
	away, refuses, hangs, stopped bool
	echoes                        bool
	// startTakes is how long BB needs for call_start.
	startTakes time.Duration
	refusesEnd bool
	callSound  []bool
	lines      []bb.Line
	labels     []bb.Label
	// refusesLabels: BB answers no to each label; losesLabels: it gives no answer to them.
	refusesLabels, losesLabels bool
	// voicesOff: the setting says not to tell people apart.
	voicesOff bool
	// people of the call that BB has already.
	people  int
	ended   []string
	address string
}

func (f *fakeServer) Address() string { return f.address }

func (f *fakeServer) set(change func()) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	change()
}

func (f *fakeServer) answer(ctx context.Context) error {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	if f.hangs {
		f.mutex.Unlock()
		<-ctx.Done()
		f.mutex.Lock()
		return ctx.Err()
	}
	if f.away {
		return errors.New("connection refused")
	}
	return nil
}

func (f *fakeServer) Settings(ctx context.Context) (bb.Settings, error) {
	s := bb.Settings{MaxCallMinutes: 60}
	s.Listener.MinLoudness, s.Listener.PauseMs, s.Listener.MaxPhraseSeconds, s.Listener.MinPhraseSeconds = 0.01, 700, 15, 0.3
	s.Listener.StopSeconds, s.Listener.BeatSeconds, s.Listener.AnswerSeconds, s.Listener.LostSeconds = 30, 5, 10, 180
	s.Listener.SpeechThreads, s.Listener.VoiceThreads = 4, 2
	if f.voicesOff {
		s.Listener.VoiceThreads = 0
	}
	return s, f.answer(ctx)
}
func (f *fakeServer) Start(ctx context.Context, callID string) (bb.Started, error) {
	select {
	case <-time.After(f.startTakes):
	case <-ctx.Done():
		return bb.Started{}, ctx.Err()
	}
	return bb.Started{StretchID: "stretch of " + callID, People: f.people}, f.answer(ctx)
}
func (f *fakeServer) Label(ctx context.Context, stretchID string, label bb.Label) (bool, error) {
	if err := f.answer(ctx); err != nil {
		return false, err
	}
	f.mutex.Lock()
	defer f.mutex.Unlock()
	if f.refusesLabels {
		return false, nil
	}
	if f.losesLabels {
		f.mutex.Unlock()
		<-ctx.Done()
		f.mutex.Lock()
		return false, ctx.Err()
	}
	if !slices.ContainsFunc(f.lines, func(l bb.Line) bool { return l.ID == label.ID }) {
		return false, nil
	}
	f.labels = append(f.labels, label)
	return true, nil
}
func (f *fakeServer) Line(ctx context.Context, stretchID string, line bb.Line) (bool, error) {
	if err := f.answer(ctx); err != nil {
		return false, err
	}
	f.mutex.Lock()
	defer f.mutex.Unlock()
	if f.refuses {
		return false, bb.Refused{Message: "this time of listening is not known"}
	}
	f.lines = append(f.lines, line)
	return !f.echoes, nil
}
func (f *fakeServer) Beat(ctx context.Context, stretchID string, beat bb.Beat) (bool, string, error) {
	err := f.answer(ctx)
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.callSound = append(f.callSound, beat.CallSound)
	if f.stopped {
		return false, StoppedByUser, err
	}
	return true, "", err
}
func (f *fakeServer) End(ctx context.Context, stretchID, reason string) error {
	if err := f.answer(ctx); err != nil {
		return err
	}
	f.mutex.Lock()
	defer f.mutex.Unlock()
	if f.refusesEnd {
		return bb.Refused{Message: "no"}
	}
	f.ended = append(f.ended, reason)
	return nil
}

// fakeSound speaks for 2 seconds of each 4 on both streams.
type fakeSound struct {
	mutex  sync.Mutex
	opened map[string]int
	open   int
	// mute: the microphone gives nothing; noCall: the sound of the Mac does not open.
	mute, noCall bool
	// changed names the stream whose device macOS replaced.
	changed string
	// asking: macOS asks the user for the microphone until it closes.
	asking chan struct{}
	// callHangs: macOS does not answer when the sound of the Mac is opened.
	callHangs chan struct{}
	silent    bool
}

func (f *fakeSound) set(change func()) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	change()
}

// A low rate keeps the test fast; the resampler has its own test.
const sampleRate = 8000

var loud, quiet = tone(0.3), tone(0.0001)

func tone(loud float64) []float32 {
	samples := make([]float32, sampleRate/10)
	for i := range samples {
		samples[i] = float32(loud * math.Sin(float64(i)/20))
	}
	return samples
}

type fakeStream struct {
	name  string
	sound *fakeSound
	stop  chan struct{}
}

func (f *fakeStream) Changed() bool {
	f.sound.mutex.Lock()
	defer f.sound.mutex.Unlock()
	if f.sound.changed != f.name {
		return false
	}
	f.sound.changed = ""
	return true
}
func (f *fakeStream) Close() error {
	f.sound.mutex.Lock()
	defer f.sound.mutex.Unlock()
	f.sound.open--
	close(f.stop)
	return nil
}
func (f *fakeSound) KeepAwake() func() { return func() {} }
func (f *fakeSound) OpenMicrophone(ctx context.Context, out func([]float32, int)) (IStream, error) {
	if f.asking != nil {
		<-f.asking
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return f.play("microphone", 0, out), nil
}
func (f *fakeSound) OpenCallSound(_ context.Context, out func([]float32, int)) (IStream, error) {
	f.mutex.Lock()
	no, hangs := f.noCall, f.callHangs
	f.mutex.Unlock()
	if hangs != nil {
		<-hangs
	}
	if no {
		return nil, errors.New("not allowed")
	}
	return f.play("call", 2, out), nil
}
func (f *fakeSound) play(name string, shift int, out func([]float32, int)) IStream {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	f.opened[name]++
	f.open++
	s := &fakeStream{name, f, make(chan struct{})}
	go func() {
		for i := 0; ; i++ {
			select {
			case <-s.stop:
				return
			case <-time.After(100 * time.Millisecond):
			}
			f.mutex.Lock()
			mute := f.mute && name == "microphone"
			f.mutex.Unlock()
			if mute {
				continue
			}
			f.mutex.Lock()
			silent := f.silent && name == "call"
			f.mutex.Unlock()
			if silent {
				out(make([]float32, sampleRate/10), sampleRate)
			} else if (i/10+shift)%4 < 2 {
				out(loud, sampleRate)
			} else {
				out(quiet, sampleRate)
			}
		}
	}()
	return s
}

type fakeSpeech struct {
	// longest is the most sound of one request, in samples.
	longest *int
	fails   bool
	hangs   bool
	closed  chan struct{}
	once    sync.Once
}

func (f *fakeSpeech) Recognize(samples []float32) ([]speech.Word, error) {
	if f.hangs {
		<-f.closed
		return nil, errors.New("killed")
	}
	if f.longest != nil {
		*f.longest = max(*f.longest, len(samples))
	}
	time.Sleep(300 * time.Millisecond)
	if f.fails {
		return nil, errors.New("broken")
	}
	var words []speech.Word
	for at := 0; at < len(samples); at += speech.SampleRate / 2 {
		words = append(words, speech.Word{Text: "word", At: float64(at) / speech.SampleRate})
	}
	return words, nil
}
func (f *fakeSpeech) Close() { f.once.Do(func() { close(f.closed) }) }

// fakePeople answers late, as the model does; says gives the voice at each second of what it heard.
type fakePeople struct {
	*fakeSpeech
	says         func(second int) int8
	given, heard int
	memory       []float32
	// breaksAt is the second from which on it fails; 0: never.
	breaksAt int
}

func (f *fakePeople) Hear(phrase []float32, now bool) ([]int8, error) {
	if f.hangs {
		<-f.closed
		return nil, errors.New("killed")
	}
	time.Sleep(200 * time.Millisecond)
	if f.fails || f.breaksAt > 0 && f.given >= f.breaksAt*speech.MomentsASecond {
		return nil, errors.New("broken")
	}
	f.given += speech.Moments(len(phrase))
	var who []int8
	for now && f.heard < f.given || f.given-f.heard >= 1000 {
		who = append(who, f.says(f.heard/speech.MomentsASecond))
		f.heard++
	}
	return who, nil
}
func (f *fakePeople) Memory() ([]float32, error) { return []float32{float32(f.given)}, nil }

type bench struct {
	*Listener
	voices   []*fakePeople
	newVoice func() *fakePeople
	server   *fakeServer
	sound    *fakeSound
	started  []*fakeSpeech
	// loads is how long a model needs until it is in memory.
	loads    time.Duration
	unloaded int
	speeches func(n int) *fakeSpeech
}

func newBench() *bench {
	b := &bench{server: &fakeServer{}, sound: &fakeSound{opened: map[string]int{}}, loads: 3 * time.Second, speeches: func(int) *fakeSpeech { return &fakeSpeech{} }}
	b.Listener = &Listener{Board: NewBoard("test"), Sound: b.sound, FirstAnswer: 15 * time.Second, StartSpeech: func(ctx context.Context, _ int) (ISpeech, error) {
		select {
		case <-time.After(b.loads):
		case <-ctx.Done():
			b.unloaded++
			return nil, ctx.Err()
		}
		s := b.speeches(len(b.started))
		s.closed = make(chan struct{})
		b.started = append(b.started, s)
		return s, nil
	}}
	b.newVoice = func() *fakePeople { return &fakePeople{fakeSpeech: &fakeSpeech{}, says: func(int) int8 { return 0 }} }
	b.StartPeople = func(ctx context.Context, _ int, memory []float32) (IPeople, error) {
		select {
		case <-time.After(b.loads):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		v := b.newVoice()
		v.closed, v.memory = make(chan struct{}), memory
		b.voices = append(b.voices, v)
		return v, nil
	}
	b.Board.Change(func(s *State) { s.Model.State, s.Voices.State = ModelReady, ModelReady })
	return b
}

func (b *bench) checkQuiet(t *testing.T) {
	t.Helper()
	if s := b.Board.State(); s.Phase != Idle || s.Waiting != 0 || s.Unsaved != 0 {
		t.Errorf("not idle: %+v", s)
	}
	if b.sound.open != 0 {
		t.Errorf("%d sound streams stay open", b.sound.open)
	}
	for i, s := range b.started {
		select {
		case <-s.closed:
		default:
			t.Errorf("speech process %d stays", i)
		}
	}
	for i, v := range b.voices {
		select {
		case <-v.closed:
		default:
			t.Errorf("people process %d stays", i)
		}
	}
	seen := map[int]bool{}
	for _, line := range b.server.lines {
		if seen[line.ID] {
			t.Errorf("line %d came twice", line.ID)
		}
		seen[line.ID] = true
	}
}

// pass lets time go by and everything come to rest, so a test reads what is settled.
func pass(d time.Duration) {
	time.Sleep(d)
	synctest.Wait()
}

func TestACallFromStartToStop(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		if err := b.Start(b.server, "call"); err != nil {
			t.Fatal(err)
		}
		if b.Start(b.server, "other") == nil {
			t.Error("two calls at once")
		}
		pass(time.Second)
		if s := b.Board.State(); s.Phase != Listening || !s.CallSound || !s.CallSoundHeard || s.StretchID != "stretch of call" {
			t.Errorf("%+v", s)
		}
		pass(20500 * time.Millisecond)
		if s := b.Board.State(); !s.Speaking[User] && !s.Speaking[Them] {
			t.Error("nobody is shown as speaking")
		}
		said := len(b.server.lines)
		b.Stop(StoppedByUser)
		pass(3 * time.Second)
		if len(b.server.lines) <= said {
			t.Error("the last words are lost")
		}
		speakers := map[string]int{}
		for _, line := range b.server.lines {
			speakers[line.Speaker]++
			if length := line.End - line.Start; length < 1.2 || length > 2.6 {
				t.Errorf("line %d has %.1f s", line.ID, length)
			}
		}
		if speakers[User] < 5 || speakers[Them] < 5 {
			t.Errorf("lines of %v", speakers)
		}
		if !slices.Equal(b.server.ended, []string{StoppedByUser}) || b.Board.State().Error != "" {
			t.Errorf("ended %v, error %q", b.server.ended, b.Board.State().Error)
		}
		b.checkQuiet(t)
	})
}

func TestStopFromAnotherScreen(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(10 * time.Second)
		b.server.set(func() { b.server.stopped = true })
		pass(10 * time.Second)
		if b.Board.State().Error != "" {
			t.Error(b.Board.State().Error)
		}
		b.checkQuiet(t)
	})
}

func TestStopDuringAStartThatHangs(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.server.hangs = true
		_ = b.Start(b.server, "call")
		pass(time.Second)
		b.Stop(StoppedByUser)
		pass(100 * time.Millisecond)
		if s := b.Board.State(); s.Phase != Idle || s.Error != "" {
			t.Errorf("%+v", s)
		}
		pass(5 * time.Second)
		b.checkQuiet(t)
	})
}

func TestBBIsAwayForAMinute(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(10 * time.Second)
		b.server.set(func() { b.server.away = true })
		pass(60 * time.Second)
		if s := b.Board.State().SeenFrom(b.server.address); s.Phase != Listening || s.Unsaved < 10 || s.UnsavedWhy == "" {
			t.Errorf("phase %s, unsaved %d %q", s.Phase, s.Unsaved, s.UnsavedWhy)
		}
		b.server.set(func() { b.server.away = false })
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		for i, line := range b.server.lines {
			if i > 0 && line.ID <= b.server.lines[i-1].ID {
				t.Error("lines out of order")
			}
		}
		if len(b.server.lines) < 40 {
			t.Errorf("only %d lines came", len(b.server.lines))
		}
		b.checkQuiet(t)
	})
}

func TestBBStaysAwayUntilAfterTheEnd(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(10 * time.Second)
		b.server.set(func() { b.server.hangs = true })
		pass(4 * time.Minute)
		if s := b.Board.State(); s.Phase != Idle || s.Unsaved == 0 || !strings.Contains(s.Error, "did not answer") {
			t.Errorf("phase %s, unsaved %d, error %q", s.Phase, s.Unsaved, s.Error)
		}
		b.server.set(func() { b.server.hangs = false })
		pass(2 * time.Minute)
		if len(b.server.lines) < 80 || len(b.server.ended) != 1 {
			t.Errorf("%d lines, ended %v", len(b.server.lines), b.server.ended)
		}
		b.checkQuiet(t)
	})
}

func TestBBForgotTheCall(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(10 * time.Second)
		b.server.set(func() { b.server.refuses = true })
		pass(5 * time.Second)
		b.Stop(StoppedByUser)
		pass(10 * time.Minute)
		if s := b.Board.State().SeenFrom(b.server.address); !strings.Contains(s.Undelivered, "did not take the last phrases") {
			t.Errorf("error %q", s.Error)
		}
		b.checkQuiet(t)
	})
}

func TestSpeechThatHangsOrBreaks(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.sound.noCall = true // one person alone, so the waiting phrases can be joined
		longest := 0
		b.speeches = func(n int) *fakeSpeech { return &fakeSpeech{hangs: n == 0, longest: &longest} }
		_ = b.Start(b.server, "call")
		pass(70 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if len(b.server.lines) < 5 || b.server.lines[0].ID != 1 {
			t.Errorf("%d lines", len(b.server.lines))
		}
		if longest == 0 || longest > 15*speech.SampleRate { // maxPhraseSeconds of the bench
			t.Errorf("one request held %d samples; the model's memory grows with it", longest)
		}
		b.checkQuiet(t)

		b = newBench()
		b.speeches = func(int) *fakeSpeech { return &fakeSpeech{fails: true} }
		_ = b.Start(b.server, "call")
		pass(60 * time.Second)
		if !strings.Contains(b.Board.State().Error, "speech to text does not work") || !strings.Contains(b.Board.State().Error, "Phrases lost") {
			t.Errorf("error %q", b.Board.State().Error)
		}
		b.checkQuiet(t)

		b = newBench()
		b.speeches = func(int) *fakeSpeech { return &fakeSpeech{hangs: true} }
		_ = b.Start(b.server, "call")
		pass(3 * time.Minute)
		if !strings.Contains(b.Board.State().Error, "the model gave no answer for 30 s") {
			t.Errorf("error %q does not name the silence", b.Board.State().Error)
		}
		b.checkQuiet(t)
	})
}

func TestDevicesThatChange(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(10 * time.Second)
		b.sound.mutex.Lock()
		b.sound.changed = "call"
		b.sound.mutex.Unlock()
		pass(2 * time.Second)
		if n := b.sound.opened["microphone"] + b.sound.opened["call"]; n != 3 {
			t.Errorf("opened %d times", n)
		}
		b.sound.mutex.Lock()
		b.sound.mute = true
		b.sound.mutex.Unlock()
		pass(6 * time.Second)
		if !b.Board.State().SoundLost {
			t.Error("a dead microphone is not shown")
		}
		b.sound.mutex.Lock()
		b.sound.mute = false
		b.sound.mutex.Unlock()
		pass(5 * time.Second)
		if b.Board.State().SoundLost {
			t.Error("the microphone is back and not shown")
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		b.checkQuiet(t)
	})
}

func TestEchoLeavesThePageAndCallSoundMayBeMissing(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.server.echoes, b.sound.noCall = true, true
		_ = b.Start(b.server, "call")
		pass(15 * time.Second)
		s := b.Board.State()
		if s.CallSound || !strings.Contains(s.CallSoundProblem, "not allowed") || len(s.Lines) != 0 || len(b.server.lines) < 2 {
			t.Errorf("%+v, %d lines", s, len(b.server.lines))
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		b.checkQuiet(t)
	})
}

func TestStopWhileMacOSAsksForTheMicrophone(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.sound.asking = make(chan struct{})
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		if b.sound.opened["call"] != 0 {
			t.Error("the sound of the Mac is open while macOS asks")
		}
		b.Stop(StoppedByUser)
		pass(100 * time.Millisecond)
		if s := b.Board.State(); s.Phase != Idle || s.Error != "" {
			t.Errorf("%+v", s)
		}
		close(b.sound.asking)
		pass(time.Second)
		if b.sound.opened["microphone"] != 0 {
			t.Error("the microphone opens after Stop")
		}
		b.checkQuiet(t)
	})
}

func TestStopWhileBBStartsTheCall(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.server.startTakes = 4 * time.Second
		_ = b.Start(b.server, "call")
		pass(time.Second)
		b.Stop(StoppedByUser)
		pass(100 * time.Millisecond)
		if s := b.Board.State(); s.Phase != Idle {
			t.Errorf("%+v", s)
		}
		b.Sent(10 * time.Second)
		if len(b.server.ended) != 1 {
			t.Errorf("BB still listens: ended %v", b.server.ended)
		}
		b.server.startTakes = 15 * time.Second
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		if s := b.Board.State(); s.Phase != Idle || !strings.Contains(s.Error, "does not answer") || len(b.server.ended) != 2 {
			t.Errorf("%+v, ended %v", s, b.server.ended)
		}
		b.checkQuiet(t)
	})
}

func TestTheOthersGoSilentAndComeBack(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.sound.noCall = true
		_ = b.Start(b.server, "call")
		pass(6 * time.Second)
		if s := b.Board.State(); s.CallSound || s.CallSoundProblem == "" {
			t.Errorf("%+v", s)
		}
		for range 2 {
			b.sound.set(func() { b.sound.noCall = false })
			pass(8 * time.Second)
			if s := b.Board.State(); !s.CallSound || s.CallSoundProblem != "" {
				t.Errorf("not back: %+v", s)
			}
			b.sound.set(func() { b.sound.noCall, b.sound.changed = true, "call" })
			pass(9 * time.Second)
		}
		if s := b.Board.State(); s.CallSound || s.CallSoundProblem == "" {
			t.Errorf("their silence is not shown: %+v", s)
		}
		if beats := b.server.callSound; beats[len(beats)-1] || !slices.Contains(beats, true) {
			t.Errorf("BB was told %v", beats)
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		b.checkQuiet(t)
	})
}

func TestAModelThatNeverLoads(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.loads = 24 * time.Hour
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(40 * time.Second)
		if s := b.Board.State(); s.Phase != Idle || b.unloaded == 0 || !strings.Contains(s.Error, "Phrases lost") {
			t.Errorf("%d ended, %+v", b.unloaded, s)
		}
		_ = b.Start(b.server, "call")
		pass(3 * time.Minute)
		if s := b.Board.State(); s.Phase != Idle || !strings.Contains(s.Error, "does not work") {
			t.Errorf("%+v", s)
		}
		b.checkQuiet(t)
	})
}

func TestWaitingSoundHasALimitAndARefusedEndIsLetGo(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.server.refusesEnd = true
		s := &session{Listener: b.Listener, speechBusy: true}
		for range 100 {
			s.heard(User, audio.Phrase{Samples: make([]float32, 15*speech.SampleRate)})
		}
		if len(s.phrases) != 40 || s.lost != 60 || b.Board.State().Error == "" {
			t.Errorf("%d wait, %d lost", len(s.phrases), s.lost)
		}
		b.Board.Change(func(b *State) { b.Waiting = 0 })
		_ = b.Start(b.server, "call")
		pass(5 * time.Second)
		b.Stop(StoppedByUser)
		pass(4 * time.Minute)
		b.sending.Wait()
		b.checkQuiet(t)
	})
}

func TestStopWhileADeviceOpensAgain(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(6 * time.Second)
		hang := make(chan struct{})
		b.sound.set(func() { b.sound.callHangs, b.sound.changed = hang, "call" })
		pass(2 * time.Second)
		if b.Board.State().Phase != Listening {
			t.Error("not listening")
		}
		b.Stop(StoppedByUser)
		pass(3 * time.Second)
		if s := b.Board.State(); s.Phase != Idle {
			t.Errorf("Stop waits for the device: %+v", s)
		}
		close(hang)
		pass(time.Second)
		b.checkQuiet(t)
	})
}

func TestANewDeviceThatGivesSilenceIsShown(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		_ = b.Start(b.server, "call")
		pass(6 * time.Second)
		if !b.Board.State().CallSoundHeard {
			t.Error("not heard")
		}
		b.sound.set(func() { b.sound.silent, b.sound.changed = true, "call" })
		pass(11 * time.Second)
		if s := b.Board.State(); !s.CallSound || s.CallSoundHeard {
			t.Errorf("%+v", s)
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		b.checkQuiet(t)
	})
}

func TestSoundThatFindsNoPlaceIsSaid(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		stop, stopWith := context.WithCancelCause(context.Background())
		busy := &session{Listener: b.Listener, stop: stop, stopWith: stopWith, pieces: make(chan piece, 5)}
		device, err := busy.openDevice(User, b.sound.OpenMicrophone)
		if err != nil {
			t.Fatal(err)
		}
		pass(2050 * time.Millisecond) // 20 pieces of 0.1 s, and nobody takes them.
		_ = device.Close()
		if missed := time.Duration(busy.missed.Load()); missed != 1500*time.Millisecond {
			t.Errorf("missed %v", missed)
		}

		_ = b.Start(b.server, "call")
		pass(5 * time.Second)
		b.session.missed.Add(int64(1500 * time.Millisecond))
		pass(2 * time.Second)
		if s := b.Board.State(); s.Phase != Listening || !strings.Contains(s.Error, "words are lost") {
			t.Errorf("the page does not know: %+v", s)
		}
		b.Stop(StoppedByUser)
		pass(time.Minute)
		b.sending.Wait()
		if s := b.Board.State(); !strings.Contains(s.Error, "Sound lost, because this Mac was too busy: 2 s.") {
			t.Errorf("after Stop: %q", s.Error)
		}
		b.checkQuiet(t)
	})
}
