package listen

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"math"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/audio"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

type IServer interface {
	// Address is where this BB is. A page of another BB sees nothing of its calls and stops none.
	Address() string
	Settings(ctx context.Context) (bb.Settings, error)
	Start(ctx context.Context, callID string) (bb.Started, error)
	Line(ctx context.Context, stretchID string, line bb.Line) (kept bool, err error)
	Label(ctx context.Context, stretchID string, label bb.Label) (taken bool, err error)
	Beat(ctx context.Context, stretchID string, beat bb.Beat) (goOn bool, reason string, err error)
	End(ctx context.Context, stretchID, reason string) error
}

// ISound is the sound of this computer. The streams give pieces to out from a thread that must not wait.
type ISound interface {
	// Opening may wait for the user's permission. When ctx ends before the user gives it, nothing opens.
	OpenMicrophone(ctx context.Context, out func(samples []float32, sampleRate int)) (IStream, error)
	// OpenCallSound is all that the computer plays.
	OpenCallSound(ctx context.Context, out func(samples []float32, sampleRate int)) (IStream, error)
	// KeepAwake keeps the computer from sleeping and from slowing this program down, until release.
	KeepAwake() (release func())
}

type IStream interface {
	// Changed: the computer now uses another device, or this one works in another way, so it must be opened again.
	Changed() bool
	Close() error
}

type ISpeech interface {
	Recognize(samples []float32) ([]speech.Word, error)
	Close()
}

// IPeople hears the phrases of the others in order and gives a voice for each moment of 10 ms, late.
type IPeople interface {
	Hear(phrase []float32, now bool) ([]int8, error)
	Memory() ([]float32, error)
	Close()
}

const (
	StoppedByUser = "stopped by the user"

	soundLostAfter = 3 * time.Second
	// linesKept stay after the server has them; its own list takes over at once.
	linesKept = 40
	chunk     = speech.SampleRate / 10
	// piecesWaiting of about 10 ms wait while the program is busy: about 20 seconds of two streams.
	piecesWaiting = 4000
	// mostWaiting is the longest sound that waits for a slow model: 10 minutes, about 40 MB.
	mostWaiting = 10 * 60 * speech.SampleRate
	// deviceRetry is the pause between two tries to open a device that does not open.
	deviceRetry = 3 * time.Second
)

type Listener struct {
	Board *Board
	Sound ISound
	// StartSpeech returns once the model is in memory, or with an error when ctx ends before; then nothing of it is left.
	StartSpeech func(ctx context.Context, threads int) (ISpeech, error)
	// StartPeople does the same for the model that tells people apart; memory is what an earlier one gave.
	StartPeople func(ctx context.Context, threads int, memory []float32) (IPeople, error)
	// FirstAnswer is the longest wait for the settings, which hold the other limits.
	FirstAnswer time.Duration

	mutex   sync.Mutex
	session *session
	unsaved map[*outbox]int
	// lastVoices are of the last call.
	lastVoices voices
	// sending outboxes have not told BB the end yet.
	sending sync.WaitGroup
}

type piece struct {
	speaker string
	samples []float32
	rate    int
	at      time.Time
	from    IStream
}

// stream is one person's sound.
type stream struct {
	speaker string
	open    func(context.Context, func([]float32, int)) (IStream, error)
	// device is nil while it does not open; problem says why. opening: the answer comes to session.opened.
	device    IStream
	problem   string
	opening   bool
	resampler *audio.Resampler
	phraser   *audio.Phraser
	chunk     []float32
	lastSound time.Time
	// lastPiece is also the time of the last try to open the device.
	lastPiece time.Time
	received  float64
	speaking  bool
	heard     bool
}

type opened struct {
	to      *stream
	device  IStream
	problem string
}

type phrase struct {
	id      int
	speaker string
	audio.Phrase
}

type recognized struct {
	speech  ISpeech
	phrases []phrase
	words   []speech.Word
	took    time.Duration
	err     error
}

type session struct {
	*Listener
	server    IServer
	callID    string
	stretchID string
	settings  bb.Settings
	// stop is canceled with the reason when recording must end.
	stop     context.Context
	stopWith context.CancelCauseFunc

	pieces  chan piece
	// missed is the sound that found no place in pieces, in ns; reported is how much of it the page knows.
	missed   atomic.Int64
	reported time.Duration
	results chan recognized
	opened  chan opened
	streams map[string]*stream
	outbox  *outbox

	// speechLife ends with the session, so a model that is still loading ends too.
	speechLife context.Context
	endSpeech  context.CancelFunc
	people     people
	told       chan told
	speech     ISpeech
	speechBusy bool
	speechFell int
	phrases    []phrase
	waiting    int
	lost       int
	nextID     int
	lastText   time.Time
}

type stopReason string

func (r stopReason) Error() string { return string(r) }

// Start begins to listen; how it goes on is in the state.
func (l *Listener) Start(server IServer, callID string) error {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	if l.session != nil {
		return errors.New("Calls for Mac listens to another call. Stop that one first: on its page, or in the menu of Calls at the top of the screen")
	}
	if state := l.Board.State(); state.Model.State != ModelReady {
		return errors.New("The speech model is not downloaded yet")
	}
	stop, stopWith := context.WithCancelCause(context.Background())
	speechLife, endSpeech := context.WithCancel(context.Background())
	s := &session{
		speechLife: speechLife, endSpeech: endSpeech,
		Listener: l, server: server, callID: callID, stop: stop, stopWith: stopWith, nextID: 1,
		pieces: make(chan piece, piecesWaiting), results: make(chan recognized, 1), told: make(chan told, 1), opened: make(chan opened, 2), streams: map[string]*stream{},
	}
	l.session = s
	l.Board.Change(func(b *State) {
		own := b.left[server.Address()]
		own.refused = ""
		b.left[server.Address()] = own
		*b = State{Version: b.Version, SpeechModel: b.SpeechModel, Model: b.Model, Voices: b.Voices, Unsaved: b.Unsaved, left: b.left, Phase: Starting, Origin: server.Address(), CallID: callID, Speaking: map[string]bool{}, Lines: []bb.Line{}}
	})
	go s.run()
	return nil
}

// RunIfIdle runs change when no call is listened to, and no call begins before it ends.
func (l *Listener) RunIfIdle(change func() error) error {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	if l.session != nil {
		return errors.New("Calls for Mac listens to a call. Try again after it")
	}
	return change()
}

// Stop ends the recording at once; the last words still become text.
func (l *Listener) Stop(reason string) {
	l.stop(reason, func(IServer) bool { return true })
}

// StopFrom is Stop by a page of the BB at origin: it ends only a call of that BB.
func (l *Listener) StopFrom(origin, reason string) {
	l.stop(reason, func(server IServer) bool { return server.Address() == origin })
}

func (l *Listener) stop(reason string, may func(IServer) bool) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	if l.session != nil && may(l.session.server) {
		l.session.stopWith(stopReason(reason))
	}
}

func (s *session) run() {
	release := s.Sound.KeepAwake()
	err := s.begin()
	if err == nil {
		s.record()
		err = s.finish()
	} else {
		s.closeStreams()
		if s.outbox != nil {
			s.outbox.close(clip("the recording did not start: " + err.Error()))
		}
		if errors.Is(err, stopReason(StoppedByUser)) {
			err = nil
		}
	}
	s.endSpeech()
	if s.speech != nil {
		s.speech.Close()
	} else if s.speechBusy {
		// It was still loading.
		if late := <-s.results; late.speech != nil {
			late.speech.Close()
		}
	}
	s.closePeople()
	release()
	// One step: a Start that comes now sets its state after this one.
	s.mutex.Lock()
	defer s.mutex.Unlock()
	s.session = nil
	s.Board.Change(func(b *State) {
		b.Phase, b.StartedAt, b.CallSound, b.SoundLost, b.Waiting, b.Speaking = Idle, 0, false, false, 0, map[string]bool{}
		if err != nil {
			b.Error = err.Error()
		}
	})
	log.Printf("%s: listening ended: %v", s.name(), cmp.Or(err, context.Cause(s.stop)))
}

// name is for the log. The id of the call would not do: it holds words of its title.
func (s *session) name() string { return cmp.Or(s.stretchID, "a call that did not start") }

func clip(reason string) string {
	r := []rune(reason)
	return string(r[:min(len(r), 300)])
}

// begin opens the sound and tells BB. Nothing is kept of the sound before BB has answered.
func (s *session) begin() error {
	ctx, cancel := context.WithTimeout(s.stop, s.FirstAnswer)
	defer cancel()
	var err error
	if s.settings, err = s.server.Settings(ctx); err != nil {
		return cmp.Or(context.Cause(s.stop), err)
	}
	s.startSpeech()
	// The microphone comes first: while macOS asks for it, nothing else is open.
	for _, speaker := range []string{User, Them} {
		l := s.settings.Listener
		st := &stream{speaker: speaker, open: s.Sound.OpenMicrophone}
		if speaker == Them {
			st.open = s.Sound.OpenCallSound
		}
		st.phraser = audio.NewPhraser(audio.PhraserSettings{
			SampleRate: speech.SampleRate, MinLoudness: l.MinLoudness, Pause: time.Duration(l.PauseMs * float64(time.Millisecond)), MaxPhraseSeconds: l.MaxPhraseSeconds, MinPhraseSeconds: l.MinPhraseSeconds,
		}, func(p audio.Phrase) { s.heard(speaker, p) })
		s.streams[speaker] = st
		s.openStream(st)
		select {
		case o := <-s.opened:
			s.use(o)
		case <-s.stop.Done():
		}
		if err := context.Cause(s.stop); err != nil {
			return err
		}
		if speaker == User && st.device == nil {
			return errors.New("The microphone does not open: " + st.problem)
		}
	}
	started, err := s.startInBB()
	if err != nil {
		return err
	}
	s.stretchID = started.StretchID
	s.outbox = s.newOutbox(s.stretchID)
	s.startPeople(started.People)
	if err := context.Cause(s.stop); err != nil {
		return err
	}
	for len(s.pieces) > 0 {
		<-s.pieces
	}
	s.missed.Store(0)
	now := time.Now()
	for _, st := range s.streams {
		st.lastSound, st.lastPiece = now, now
	}
	s.Board.Change(func(b *State) { b.Phase, b.StretchID, b.StartedAt = Listening, s.stretchID, unix(now) })
	log.Printf("%s: listening, call sound %t", s.name(), s.streams[Them].device != nil)
	return nil
}

// startInBB: an answer that comes after Stop, or too late, still names a time of listening that BB must end.
func (s *session) startInBB() (bb.Started, error) {
	type answer struct {
		bb.Started
		err error
	}
	answered := make(chan answer, 1)
	wait := seconds(s.settings.Listener.AnswerSeconds)
	s.sending.Go(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*wait)
		defer cancel()
		started, err := s.server.Start(ctx, s.callID)
		answered <- answer{started, err}
	})
	why := error(errors.New("BB does not answer"))
	select {
	case a := <-answered:
		return a.Started, a.err
	case <-s.stop.Done():
		why = context.Cause(s.stop)
	case <-time.After(wait):
	}
	s.sending.Go(func() {
		if late := <-answered; late.err == nil {
			s.newOutbox(late.StretchID).close(clip("the recording did not start: " + why.Error()))
		}
	})
	return bb.Started{}, why
}

func (s *session) newOutbox(stretchID string) *outbox {
	o := &outbox{server: s.server, callID: s.callID, stretchID: stretchID, settings: s.settings, taken: s.taken, unsaved: s.countUnsaved, wake: make(chan struct{}, 1)}
	s.sending.Go(o.run)
	return o
}

// Sent waits until BB has all lines and the end of each call, at most for the given time.
func (l *Listener) Sent(most time.Duration) {
	sent := make(chan struct{})
	go func() {
		l.sending.Wait()
		close(sent)
	}()
	select {
	case <-sent:
	case <-time.After(most):
	}
}

func unix(t time.Time) float64 { return float64(t.UnixMilli()) / 1000 }

// openStream closes the device of st and opens the one of now. macOS may take its time or ask the user, and Stop must not
// wait for that, so the answer comes to s.opened.
func (s *session) openStream(st *stream) {
	old := st.device
	st.device, st.opening = nil, true
	go func() {
		if old != nil {
			_ = old.Close()
		}
		device, err := s.openDevice(st.speaker, st.open)
		if err != nil {
			s.opened <- opened{to: st, problem: err.Error()}
			return
		}
		s.opened <- opened{to: st, device: device}
	}()
}

// use takes the answer of openStream. What is left of an earlier device goes: its rate may differ.
func (s *session) use(o opened) {
	st := o.to
	if o.problem != "" && o.problem != st.problem {
		log.Printf("sound of %s does not open: %s", st.speaker, o.problem)
	}
	st.device, st.problem, st.opening = o.device, o.problem, false
	st.resampler, st.chunk, st.lastPiece = nil, nil, time.Now()
	if st.speaker == Them {
		// Another device may be silent for another reason.
		st.heard = false
		s.Board.Change(func(b *State) {
			b.CallSound, b.CallSoundHeard, b.CallSoundProblem = st.device != nil, false, ""
			if st.problem != "" {
				b.CallSoundProblem = "The others are not heard: " + st.problem
			}
		})
	}
}

func (s *session) openDevice(speaker string, open func(context.Context, func([]float32, int)) (IStream, error)) (IStream, error) {
	var from IStream
	ready := make(chan struct{})
	device, err := open(s.stop, func(samples []float32, rate int) {
		at := time.Now()
		if s.stop.Err() != nil {
			return
		}
		select {
		case <-ready:
		default:
			return // The first pieces come before the device has its name here.
		}
		select {
		case s.pieces <- piece{speaker, samples, rate, at, from}:
		default: // Busy for 20 seconds: a lost piece is better than a blocked sound system.
			s.missed.Add(int64(len(samples)) * int64(time.Second) / int64(rate))
		}
	})
	if err != nil {
		if device != nil {
			_ = device.Close()
		}
		return nil, err
	}
	from = device
	close(ready)
	return device, nil
}

// closeStreams: st.device stays as the name of the sound that is not read yet.
func (s *session) closeStreams() {
	for _, st := range s.streams {
		if st.opening {
			go func() {
				if late := <-s.opened; late.device != nil {
					_ = late.device.Close()
				}
			}()
		}
		if st.device != nil {
			if err := st.device.Close(); err != nil {
				log.Print(err)
			}
		}
	}
}

func (s *session) record() {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	begun, lastAnswer, lastBeat := time.Now(), time.Now(), time.Time{}
	type beaten struct {
		goOn   bool
		reason string
		err    error
	}
	beats := make(chan beaten, 1)
	beating := false
	for {
		select {
		case <-s.stop.Done():
			return
		case p := <-s.pieces:
			s.feed(p)
		case r := <-s.results:
			s.recognized(r)
		case t := <-s.told:
			s.toldPeople(t)
		case o := <-s.opened:
			s.use(o)
		case b := <-beats:
			beating = false
			if b.err == nil {
				lastAnswer = time.Now()
				if !b.goOn {
					s.stopWith(stopReason(cmp.Or(b.reason, "BB ended it")))
				}
			}
		case now := <-tick.C:
			s.checkStreams(now)
			s.checkPeople(now)
			s.checkMissed()
			if minutes := s.settings.MaxCallMinutes; now.Sub(begun).Minutes() > minutes {
				s.stopWith(stopReason(fmt.Sprintf("the limit of %g minutes", minutes)))
			}
			if now.Sub(lastAnswer) > seconds(s.settings.Listener.LostSeconds) {
				s.stopWith(stopReason("the BB server did not answer"))
			}
			if beating || now.Sub(lastBeat) < seconds(s.settings.Listener.BeatSeconds) {
				continue
			}
			beating = true
			beat := bb.Beat{CallSound: s.streams[Them].device != nil, Model: s.report(now.Sub(lastBeat)), Waiting: len(s.phrases)}
			lastBeat = now
			go func() {
				ctx, cancel := context.WithTimeout(s.stop, seconds(s.settings.Listener.AnswerSeconds))
				defer cancel()
				goOn, reason, err := s.server.Beat(ctx, s.stretchID, beat)
				beats <- beaten{goOn, reason, err}
			}()
		}
	}
}

// report is for the server's log, in coarse steps, so it grows by a few lines per call.
func (s *session) report(since time.Duration) string {
	parts := []string{"Mac program " + s.Board.State().Version}
	for _, speaker := range slices.Sorted(maps.Keys(s.streams)) {
		st := s.streams[speaker]
		if share := st.received / since.Seconds(); since < time.Hour && share < 0.95 {
			parts = append(parts, fmt.Sprintf("sound of %s %d%%", speaker, int(share*10)*10))
		}
		st.received = 0
	}
	return strings.Join(parts, ", ")
}

func (s *session) feed(p piece) {
	st := s.streams[p.speaker]
	if st == nil || st.device != p.from {
		return
	}
	st.lastPiece = p.at
	st.received += float64(len(p.samples)) / float64(p.rate)
	// Exact zeros are what macOS gives without a permission, or for a microphone that is off.
	if slices.ContainsFunc(p.samples, func(x float32) bool { return x != 0 }) {
		st.lastSound = p.at
		if p.speaker == Them && !st.heard {
			st.heard = true
			s.Board.Change(func(b *State) { b.CallSoundHeard = true })
		}
	}
	if st.resampler == nil || st.resampler.From != p.rate {
		st.resampler = audio.NewResampler(p.rate, speech.SampleRate)
	}
	st.chunk = append(st.chunk, st.resampler.Feed(p.samples)...)
	for len(st.chunk) >= chunk {
		whole := st.chunk[:chunk:chunk]
		st.chunk = st.chunk[chunk:]
		st.phraser.Feed(whole, p.at)
	}
	if now := st.phraser.Speaking(); now != st.speaking {
		st.speaking = now
		s.Board.Change(func(b *State) { b.Speaking[p.speaker] = now })
	}
}

// checkStreams opens a device again when the user changed it or it went silent for good, for example headphones that came on.
func (s *session) checkStreams(now time.Time) {
	for _, st := range s.streams {
		silent := now.Sub(st.lastPiece)
		if st.opening || st.device == nil && silent < deviceRetry || st.device != nil && silent <= soundLostAfter && !st.device.Changed() {
			continue
		}
		if st.device != nil {
			log.Printf("sound of %s: opening the device again; %.0f s without sound", st.speaker, silent.Seconds())
		}
		st.phraser.Flush()
		if st.speaking {
			st.speaking = false
			s.Board.Change(func(b *State) { b.Speaking[st.speaker] = false })
		}
		s.openStream(st)
	}
	lost := now.Sub(s.streams[User].lastSound) > soundLostAfter
	if s.Board.State().SoundLost != lost {
		s.Board.Change(func(b *State) { b.SoundLost = lost })
	}
}

func (s *session) checkMissed() {
	missed := time.Duration(s.missed.Load())
	if missed == s.reported {
		return
	}
	if s.reported == 0 {
		log.Print("the program is too slow: sound is lost")
	}
	s.reported = missed
	s.Board.Change(func(b *State) { b.Error = "This Mac is too busy now: some words are lost." })
}

func (s *session) heard(speaker string, p audio.Phrase) {
	if s.waiting+len(p.Samples) > mostWaiting {
		if s.lost++; s.lost == 1 {
			log.Print("speech to text is too slow: 10 minutes wait, new phrases are lost")
			s.Board.Change(func(b *State) { b.Error = "Speech to text is too slow on this Mac now: new phrases are lost." })
		}
		return
	}
	s.waiting += len(p.Samples)
	heard := phrase{s.nextID, speaker, p}
	s.phrases = append(s.phrases, heard)
	s.nextID++
	if speaker == Them {
		s.hearPeople(heard)
	}
	s.Board.Change(func(b *State) { b.Waiting = len(s.phrases) })
	s.recognizeNext()
}

func (s *session) startSpeech() {
	s.speechBusy = true
	threads := int(s.settings.Listener.SpeechThreads)
	go func() {
		ctx, cancel := context.WithTimeout(s.speechLife, seconds(s.settings.Listener.StopSeconds))
		defer cancel()
		started, err := s.StartSpeech(ctx, threads)
		if err != nil {
			started = nil
		}
		s.results <- recognized{speech: started, err: err}
	}()
}

// recognizeNext gives the oldest phrases to the model. Phrases of one person that wait together go as one piece, so a queue
// empties faster; the piece is no longer than one phrase can be, because the model's memory grows with it.
func (s *session) recognizeNext() {
	if s.speechBusy || s.speech == nil || len(s.phrases) == 0 {
		return
	}
	var taken []phrase
	var samples []float32
	most := int(s.settings.Listener.MaxPhraseSeconds * speech.SampleRate)
	for _, p := range s.phrases {
		if len(taken) > 0 && (p.speaker != taken[0].speaker || len(samples)+len(p.Samples) > most) {
			break
		}
		taken = append(taken, p)
		samples = append(samples, p.Samples...)
	}
	s.recognize(recognized{phrases: taken}, samples)
}

func (s *session) recognize(work recognized, samples []float32) {
	s.speechBusy = true
	model := s.speech
	// A model that hangs is ended; its phrases go to a new one.
	hung := time.AfterFunc(seconds(s.settings.Listener.StopSeconds), model.Close)
	go func() {
		began := time.Now()
		work.words, work.err = model.Recognize(samples)
		work.err = s.whyEnded(hung, work.err)
		work.took = time.Since(began)
		work.speech = model
		s.results <- work
	}()
}

// whyEnded says that the model was ended because it was silent; its own error then only says that the process is gone.
func (s *session) whyEnded(hung *time.Timer, err error) error {
	if !hung.Stop() && err != nil {
		return fmt.Errorf("the model gave no answer for %g s, so it was ended", s.settings.Listener.StopSeconds)
	}
	return err
}

func (s *session) recognized(r recognized) {
	s.speechBusy = false
	s.lastText = time.Now()
	if r.err != nil {
		log.Printf("speech: %v", r.err)
		if r.speech != nil {
			r.speech.Close()
		}
		s.speech = nil
		s.speechFell++
		if s.speechFell > 2 {
			s.stopWith(stopReason("speech to text does not work: " + r.err.Error()))
			return
		}
		s.startSpeech()
		return
	}
	s.speech = r.speech
	if len(r.phrases) > 0 {
		s.phrases = s.phrases[len(r.phrases):]
		for _, p := range r.phrases {
			s.waiting -= len(p.Samples)
		}
		first, last := r.phrases[0], r.phrases[len(r.phrases)-1]
		text := speech.Text(r.words)
		line := bb.Line{ID: first.id, Speaker: first.speaker, Start: unix(first.Start), End: unix(last.End), Text: text, SttMs: r.took.Milliseconds()}
		s.Board.Change(func(b *State) {
			b.Waiting = len(s.phrases)
			if text != "" {
				b.Lines = append(b.Lines, line)
			}
		})
		if text != "" {
			s.outbox.add(line)
			if line.Speaker == Them && !s.people.off && s.people.hears(r.phrases) {
				s.people.lines = append(s.people.lines, newHeardLine(r.phrases, r.words))
				s.labelLines()
			}
		}
	}
	s.recognizeNext()
}

func (s *session) taken(line bb.Line, kept bool) {
	s.Board.Change(func(b *State) {
		if b.StretchID != s.stretchID {
			return
		}
		if !kept {
			b.Lines = slices.DeleteFunc(b.Lines, func(l bb.Line) bool { return l.ID == line.ID })
		}
		b.Lines = b.Lines[max(0, len(b.Lines)-max(linesKept, s.outbox.left())):]
	})
}

func (s *session) countUnsaved(count int, why error) {
	// Under one lock, so an older count never follows a newer one.
	s.mutex.Lock()
	defer s.mutex.Unlock()
	if s.Listener.unsaved == nil {
		s.Listener.unsaved = map[*outbox]int{}
	}
	s.Listener.unsaved[s.outbox] = count
	if count == 0 {
		delete(s.Listener.unsaved, s.outbox)
	}
	all, sum := 0, 0
	for o, n := range s.Listener.unsaved {
		all += n
		if o.server.Address() == s.server.Address() {
			sum += n
		}
	}
	s.Board.Change(func(b *State) {
		own := b.left[s.server.Address()]
		own.unsaved, own.why = sum, ""
		if sum > 0 && why != nil {
			own.why = why.Error()
		}
		if count == 0 && why != nil {
			own.refused = strings.TrimSpace(own.refused + " " + why.Error())
		}
		b.Unsaved, b.left[s.server.Address()] = all, own
	})
}

// finish turns what was heard into text and gives it to BB, as long as either goes on.
func (s *session) finish() error {
	s.closeStreams()
	for len(s.pieces) > 0 {
		s.feed(<-s.pieces)
	}
	for _, st := range s.streams {
		if len(st.chunk) > 0 {
			st.phraser.Feed(st.chunk, st.lastPiece)
		}
		st.phraser.Flush()
	}
	s.Board.Change(func(b *State) {
		b.Phase, b.CallSound, b.SoundLost, b.Speaking = Stopping, false, false, map[string]bool{}
	})
	s.lastText = time.Now()
	stopped := s.lastText
	left := s.outbox.left()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for (len(s.phrases) > 0 && s.speechFell <= 2 || s.outbox.left() > 0) && time.Since(s.lastText) < seconds(s.settings.Listener.StopSeconds) {
		select {
		case r := <-s.results:
			s.recognized(r)
		case t := <-s.told:
			s.toldPeople(t)
			s.askPeople(true)
		case <-tick.C:
			s.askPeople(true)
			if n := s.outbox.left(); n != left {
				left, s.lastText = n, time.Now()
			}
		}
	}
	s.finishPeople(stopped.Add(seconds(s.settings.Listener.StopSeconds)))
	reason := context.Cause(s.stop).Error()
	s.outbox.close(clip(reason))
	var why []string
	if reason != StoppedByUser {
		why = append(why, "Listening stopped: "+reason+".")
	}
	if lost := s.lost + len(s.phrases); lost > 0 {
		why = append(why, fmt.Sprintf("Phrases lost: %d.", lost))
	}
	if missed := time.Duration(s.missed.Load()); missed > 0 {
		why = append(why, fmt.Sprintf("Sound lost, because this Mac was too busy: %.0f s.", math.Ceil(missed.Seconds())))
	}
	if len(why) == 0 {
		return nil
	}
	return errors.New(strings.Join(why, " "))
}
