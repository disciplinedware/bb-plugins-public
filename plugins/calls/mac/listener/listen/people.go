package listen

import (
	"context"
	"log"
	"maps"
	"slices"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

const (
	// answerAfter is how long a phrase waits for more speech before the people in it are asked for.
	answerAfter = 10 * time.Second
	// mostUntold is the longest sound that waits for a slow model; a name that comes later helps nobody.
	mostUntold = 3 * 60 * speech.SampleRate
	// A voice counts as a person once it spoke so many moments of 10 ms with no other voice between, and a turn inside a line after so
	// many: a cough or a bad line makes no person. The sum of its moments says nothing, because stray ones add up in a long call.
	momentsOfPerson = 150
	momentsOfTurn   = 40
	// longestWord is the most moments after its begin that belong to a word before a pause.
	longestWord = 60
)

// people finds out who of the others said each line. Its failure costs only that: the lines go to BB before it.
type people struct {
	model IPeople
	busy  bool
	// off: it failed, or its model is not downloaded, until the next Start.
	off bool
	// late: only the model was missing. It joins once it is downloaded and names the lines from there on; known is as in startPeople.
	late    bool
	known   int
	phrases []phrase
	waiting int
	// starts has the moment of the voices' time at which each phrase begins; given is where the next one will.
	starts map[int]int
	given  int
	// who speaks at each moment so far, as the model numbers them.
	who []int8
	// unbroken is how many of the last ones are of latest, the last voice; silence neither adds to them nor ends them.
	unbroken int
	latest   int8
	// since when a moment waits for an answer.
	since time.Time
	lines []heardLine
	voices
}

// voices is what the next Start of the same call goes on from, so a person keeps the number. It stays in this program's memory.
type voices struct {
	// server and callID name the call: two BB can have calls of one name.
	server string
	callID string
	memory []float32
	// longest is the most moments that each voice of the model spoke with no other voice between; numbers are what BB calls the people.
	longest [speech.MostVoices]int
	numbers map[int8]int
	last    int
}

// heardLine keeps no sound: a line can wait for a long time until somebody is a person.
type heardLine struct {
	id      int
	phrases []heardPhrase
	words   []speech.Word
}

type heardPhrase struct {
	id         int
	start, end time.Time
	samples    int
}

func newHeardLine(phrases []phrase, words []speech.Word) heardLine {
	line := heardLine{id: phrases[0].id, words: words}
	for _, p := range phrases {
		line.phrases = append(line.phrases, heardPhrase{p.id, p.Start, p.End, len(p.Samples)})
	}
	return line
}

type told struct {
	model IPeople
	who   []int8
	// memory after these moments; nil: as before.
	memory []float32
	err    error
}

func (s *session) startPeople(known int) {
	p := &s.people
	threads := int(s.settings.Listener.VoiceThreads)
	ready := s.Board.State().Voices.State == ModelReady
	p.starts, p.known = map[int]int{}, known
	p.off, p.late = !ready || threads < 1, !ready && threads > 0
	if p.voices = s.lastVoices; p.server == s.server.Address() && p.callID == s.callID && p.last >= known {
		p.numbers = maps.Clone(p.numbers)
	} else {
		p.voices = voices{server: s.server.Address(), callID: s.callID, numbers: map[int8]int{}, last: known}
	}
	if p.off {
		log.Printf("people: not told apart yet: model downloaded %t, cores %d", ready, threads)
		return
	}
	p.busy = true
	memory := p.memory
	go func() {
		ctx, cancel := context.WithTimeout(s.speechLife, 2*seconds(s.settings.Listener.StopSeconds))
		defer cancel()
		model, err := s.StartPeople(ctx, threads, memory)
		if err != nil {
			model = nil
		}
		s.told <- told{model: model, err: err}
	}()
}

func (s *session) hearPeople(p phrase) {
	if s.people.off {
		return
	}
	s.people.starts[p.id] = s.people.given
	s.people.given += speech.Moments(len(p.Samples))
	s.people.phrases = append(s.people.phrases, p)
	s.people.waiting += len(p.Samples)
	if s.people.waiting > mostUntold {
		s.losePeople("the model is too slow on this computer now")
		return
	}
	s.askPeople(false)
}

// hears: the model got all the sound of a line, so not one that began before it joined.
func (p *people) hears(phrases []phrase) bool {
	return !slices.ContainsFunc(phrases, func(one phrase) bool { _, given := p.starts[one.id]; return !given })
}

// askPeople gives the model the next phrase; now asks for the people up to the last one.
func (s *session) askPeople(now bool) {
	p := &s.people
	if p.busy || p.off || len(p.phrases) == 0 && (!now || len(p.who) == p.given) {
		return
	}
	var samples []float32
	if len(p.phrases) > 0 {
		samples = p.phrases[0].Samples
		p.phrases = p.phrases[1:]
		p.waiting -= len(samples)
		now = now && len(p.phrases) == 0
	}
	if p.since.IsZero() {
		p.since = time.Now()
	}
	p.busy = true
	model := p.model
	hung := time.AfterFunc(seconds(s.settings.Listener.StopSeconds), model.Close)
	go func() {
		t := told{model: model}
		if t.who, t.err = model.Hear(samples, now); t.err == nil && len(t.who) > 0 {
			t.memory, t.err = model.Memory()
		}
		t.err = s.whyEnded(hung, t.err)
		s.told <- t
	}()
}

// checkPeople asks for the people of phrases that waited long enough for more speech.
func (s *session) checkPeople(now time.Time) {
	p := &s.people
	if p.late && s.Board.State().Voices.State == ModelReady {
		s.startPeople(p.known)
	}
	if !p.since.IsZero() && now.Sub(p.since) >= answerAfter && !s.streams[Them].speaking {
		s.askPeople(true)
	}
}

func (s *session) toldPeople(t told) {
	p := &s.people
	p.busy, p.model = false, t.model
	if p.off {
		return
	}
	if t.err != nil {
		s.losePeople(t.err.Error())
		return
	}
	if t.memory != nil {
		p.memory = t.memory
	}
	for _, voice := range t.who {
		p.who = append(p.who, voice)
		if voice == speech.Nobody {
			continue
		}
		if voice != p.latest {
			p.latest, p.unbroken = voice, 0
		}
		p.unbroken++
		p.longest[voice] = max(p.longest[voice], p.unbroken)
	}
	if len(p.who) == p.given {
		p.since = time.Time{}
	} else if len(t.who) > 0 {
		p.since = time.Now()
	}
	s.labelLines()
	s.askPeople(false)
}

func (s *session) losePeople(why string) {
	p := &s.people
	log.Printf("people: not told apart from here on: %s", why)
	p.off, p.phrases, p.lines, p.since = true, nil, nil, time.Time{}
	s.Board.Change(func(b *State) { b.PeopleLost = true })
	if p.model != nil {
		p.model.Close()
	}
}

// labelLines tells BB who said the lines that the model has heard to the end. The first lines wait until somebody is a person.
func (s *session) labelLines() {
	p := &s.people
	if !p.knowsAnybody() {
		return
	}
	for len(p.lines) > 0 {
		line := p.lines[0]
		last := line.phrases[len(line.phrases)-1]
		if p.starts[last.id]+speech.Moments(last.samples) > len(p.who) {
			return
		}
		p.lines = p.lines[1:]
		if parts := p.parts(line); len(parts) > 0 {
			s.outbox.addLabel(bb.Label{ID: line.id, Parts: parts})
		}
	}
}

type turn struct {
	voice        int8
	first, words int
	moments      int
}

// parts splits a line where another person goes on; nil: nobody known said it.
func (p *people) parts(line heardLine) []bb.Part {
	var turns []turn
	for i := range line.words {
		from := p.momentOf(line, i)
		to := from + longestWord
		if i+1 < len(line.words) {
			to = min(to, max(from+1, p.momentOf(line, i+1)))
		}
		voice, moments := most(p.who[from:min(to, len(p.who))])
		if n := len(turns); n > 0 && (turns[n-1].voice == voice || voice == speech.Nobody) {
			turns[n-1].words++
			turns[n-1].moments += moments
		} else {
			turns = append(turns, turn{voice, i, 1, moments})
		}
	}
	turns = p.join(turns)
	parts := make([]bb.Part, len(turns))
	for i, t := range turns {
		number, known := p.numbers[t.voice]
		if !known {
			p.last++
			number = p.last
			p.numbers[t.voice] = number
		}
		// The first part begins with the line, so the page finds the line in the file again.
		at := unix(line.phrases[0].start)
		if i > 0 {
			at = line.timeOf(line.words[t.first].At)
		}
		parts[i] = bb.Part{Person: number, Start: at, Words: t.words}
	}
	return parts
}

func (p *people) isPerson(voice int8) bool {
	if voice == speech.Nobody {
		return false
	}
	_, known := p.numbers[voice]
	return known || p.longest[voice] >= momentsOfPerson
}

func (p *people) knowsAnybody() bool {
	return len(p.numbers) > 0 || slices.ContainsFunc(p.longest[:], func(moments int) bool { return moments >= momentsOfPerson })
}

// join gives a turn that is too short, or of a voice that is no person yet, to the turn before it, else to the one after it.
func (p *people) join(turns []turn) []turn {
	var joined []turn
	early := 0
	for _, t := range turns {
		n := len(joined)
		switch {
		case n > 0 && (joined[n-1].voice == t.voice || t.moments < momentsOfTurn || !p.isPerson(t.voice)):
			joined[n-1].words += t.words
		case n == 0 && (!p.isPerson(t.voice) || t.moments < momentsOfTurn && len(turns) > 1):
			early += t.words
		default:
			joined = append(joined, turn{t.voice, t.first, t.words, t.moments})
		}
	}
	if len(joined) > 0 {
		joined[0].first -= early
		joined[0].words += early
		return joined
	}
	// Only short turns: the line stays whole.
	longest := turn{}
	for _, t := range turns {
		if p.isPerson(t.voice) && t.moments > longest.moments {
			longest = t
		}
	}
	if longest.moments == 0 {
		return nil
	}
	return []turn{{longest.voice, 0, count(turns), longest.moments}}
}

func count(turns []turn) (words int) {
	for _, t := range turns {
		words += t.words
	}
	return words
}

func most(who []int8) (voice int8, moments int) {
	voice = speech.Nobody
	var spoken [speech.MostVoices]int
	for _, v := range who {
		if v != speech.Nobody {
			spoken[v]++
		}
	}
	for v, n := range spoken {
		if n > moments {
			voice, moments = int8(v), n
		}
	}
	return voice, moments
}

// momentOf is where word i begins in the voices' time. The phrases of a line follow each other there and in the sound of
// the line, but each fills whole frames of the voices' model.
func (p *people) momentOf(line heardLine, i int) int {
	at := int(line.words[i].At * speech.SampleRate)
	for _, phrase := range line.phrases {
		if at < phrase.samples {
			return min(p.starts[phrase.id]+at*speech.MomentsASecond/speech.SampleRate, len(p.who)-1)
		}
		at -= phrase.samples
	}
	return len(p.who) - 1
}

// timeOf is the clock at a place in the joined sound of the line.
func (l heardLine) timeOf(at float64) float64 {
	for _, phrase := range l.phrases {
		length := float64(phrase.samples) / speech.SampleRate
		if at < length {
			return unix(phrase.start) + at
		}
		at -= length
	}
	return unix(l.phrases[len(l.phrases)-1].end)
}

// finishPeople waits for the people of the last lines.
func (s *session) finishPeople(until time.Time) {
	p := &s.people
	s.endLoading(p)
	for !p.off && (p.busy || len(p.who) < p.given) {
		s.askPeople(true)
		select {
		case t := <-s.told:
			s.toldPeople(t)
		case <-time.After(time.Until(until)):
			s.losePeople("no time was left after Stop")
		}
	}
}

// endLoading: a model that still loads at Stop helps only when a line waits for it.
func (s *session) endLoading(p *people) {
	if p.model == nil && p.busy && len(p.lines) == 0 {
		p.off = true
	}
}

// closePeople leaves no process behind, also one that is still loading, and keeps the voices for the next Start of this
// call, also when the process failed.
func (s *session) closePeople() {
	if len(s.people.memory) > 0 {
		s.lastVoices = s.people.voices
	}
	if s.people.busy {
		if t := <-s.told; t.model != nil {
			t.model.Close()
		}
	} else if s.people.model != nil {
		s.people.model.Close()
	}
}
