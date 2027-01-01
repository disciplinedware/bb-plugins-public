package listen

import (
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/audio"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

func them(lines []bb.Line) (own []bb.Line) {
	return slices.DeleteFunc(slices.Clone(lines), func(l bb.Line) bool { return l.Speaker != Them })
}

func TestWhoSaidEachLine(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.newVoice = func() *fakePeople {
			return &fakePeople{fakeSpeech: &fakeSpeech{}, says: func(second int) int8 { return int8(second / 7 % 2) }}
		}
		_ = b.Start(b.server, "call")
		pass(60 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		lines := them(b.server.lines)
		if len(lines) < 10 || len(b.server.labels) != len(lines) {
			t.Fatalf("%d lines, %d labels", len(lines), len(b.server.labels))
		}
		people := map[int]int{}
		for i, label := range b.server.labels {
			words := 0
			for _, part := range label.Parts {
				people[part.Person]++
				words += part.Words
				if part.Start < lines[i].Start || part.Start > lines[i].End+0.7 {
					t.Errorf("a part of line %d begins outside it", label.ID)
				}
			}
			if label.ID != lines[i].ID || words != len(speechWords(lines[i].Text)) || label.Parts[0].Start != lines[i].Start {
				t.Errorf("label %+v for %+v", label, lines[i])
			}
		}
		if len(people) != 2 || people[1] == 0 || people[2] == 0 {
			t.Errorf("people %v", people)
		}
		b.checkQuiet(t)

		// The next Start of the same call goes on with the same voices; another call begins anew.
		b.server.people, b.server.lines = 2, nil
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if v := b.voices[1]; len(v.memory) == 0 {
			t.Error("the voices were forgotten")
		}
		if last := b.server.labels[len(b.server.labels)-1]; last.Parts[0].Person > 2 {
			t.Errorf("a known person got the number %d", last.Parts[0].Person)
		}
		b.server.people, b.server.lines = 3, nil
		_ = b.Start(b.server, "other")
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if last := b.server.labels[len(b.server.labels)-1]; len(b.voices[2].memory) != 0 || last.Parts[0].Person < 4 {
			t.Errorf("another call goes on with %+v", last)
		}
		b.checkQuiet(t)
	})
}

// The model of the voices is still on its way at Start: the lines after it have their person, those before it stay without one.
func TestThePeopleComeWhenTheirModelIsThere(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.Board.Change(func(s *State) { s.Voices.State = ModelLoading })
		_ = b.Start(b.server, "call")
		pass(30 * time.Second)
		if len(b.server.labels) != 0 || len(b.voices) != 0 {
			t.Fatalf("%d labels, %d models", len(b.server.labels), len(b.voices))
		}
		before := b.server.lines[len(b.server.lines)-1].ID
		b.Board.Change(func(s *State) { s.Voices.State = ModelReady })
		pass(40 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if len(b.server.labels) < 5 || b.server.labels[0].ID <= before || len(b.voices) != 1 {
			t.Errorf("%d labels, %d models", len(b.server.labels), len(b.voices))
		}
		b.checkQuiet(t)
	})
}

// Two BB can have a call of one name; the voices of one never name the people of the other.
func TestTheVoicesOfOneBBStayThere(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		b.server.address = "https://one.example"
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		b.StopFrom("https://two.example", StoppedByUser)
		pass(time.Second)
		if s := b.Board.State(); s.Phase != Listening || s.SeenFrom("https://one.example").CallID != "call" {
			t.Errorf("another BB stopped the call: %+v", s)
		}
		if s := b.Board.State().SeenFrom("https://two.example"); s.Phase != Idle || s.CallID != "" || s.StretchID != "" || len(s.Lines) != 0 || s.Model.State != ModelReady {
			t.Errorf("another BB sees %+v", s)
		}
		b.StopFrom("https://one.example", StoppedByUser)
		pass(5 * time.Second)
		b.server = &fakeServer{address: "https://two.example"}
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if len(b.voices) != 2 || len(b.voices[1].memory) != 0 {
			t.Error("the voices of one BB went to the other")
		}
		b.checkQuiet(t)
	})
}

// The last lines of one BB wait, and it refuses them for good, while a call of another BB is recorded and after it.
func TestOneBBLearnsNothingOfTheLinesThatAnotherDidNotTake(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		one, two := &fakeServer{address: "https://one.example"}, &fakeServer{address: "https://two.example"}
		b.server = one
		_ = b.Start(one, "call")
		pass(10 * time.Second)
		one.set(func() { one.refuses = true })
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		for b.Board.State().Phase != Idle {
			pass(time.Second)
		}
		_ = b.Start(two, "call")
		pass(20 * time.Second)
		if s := b.Board.State(); s.SeenFrom(one.address).Unsaved == 0 || s.SeenFrom(one.address).UnsavedWhy == "" || s.SeenFrom(two.address).Unsaved != 0 || s.SeenFrom(two.address).UnsavedWhy != "" || s.Unsaved == 0 {
			t.Errorf("one sees %+v, two sees %+v", s.SeenFrom(one.address), s.SeenFrom(two.address))
		}
		check := func(when string) {
			t.Helper()
			s := b.Board.State()
			if of := s.SeenFrom(one.address); !strings.Contains(of.Undelivered, "did not take the last phrases of the call call: this time of listening is not known. Copy them if you need them: \"") || of.Unsaved != 0 {
				t.Errorf("%s, the BB of the lines sees %d, %q", when, of.Unsaved, of.Undelivered)
			}
			if of := s.SeenFrom(two.address); of.Error != "" || of.Undelivered != "" || of.Unsaved != 0 {
				t.Errorf("%s, another BB sees %d, %q", when, of.Unsaved, of.Undelivered)
			}
		}
		pass(5 * time.Minute)
		check("during the next call")
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		check("after the next call")
		one.set(func() { one.refuses = false })
		_ = b.Start(one, "call")
		pass(20 * time.Second)
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if s := b.Board.State().SeenFrom(one.address); s.Undelivered != "" {
			t.Errorf("an old loss stays: %q", s.Undelivered)
		}
	})
}

// The process ends in the middle of a call: after Stop and Continue a person has the number from before.
func TestThePeopleKeepTheirNumbersAfterAFailure(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		b := newBench()
		voice, breaksAt := int8(5), 20
		b.newVoice = func() *fakePeople {
			return &fakePeople{fakeSpeech: &fakeSpeech{}, breaksAt: breaksAt, says: func(int) int8 { return voice }}
		}
		_ = b.Start(b.server, "call")
		pass(60 * time.Second)
		if !b.Board.State().PeopleLost {
			t.Error("the page does not learn that the people are lost")
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		before := len(b.server.labels)
		b.server.people, b.server.lines, breaksAt = 1, nil, 0
		_ = b.Start(b.server, "call")
		pass(20 * time.Second)
		if b.Board.State().PeopleLost {
			t.Error("the people are still lost after Continue")
		}
		b.Stop(StoppedByUser)
		pass(5 * time.Second)
		if before == 0 || len(b.server.labels) == before {
			t.Fatalf("%d labels before, %d after", before, len(b.server.labels))
		}
		for _, label := range b.server.labels {
			if label.Parts[0].Person != 1 {
				t.Errorf("the only person has the number %d", label.Parts[0].Person)
			}
		}
		b.checkQuiet(t)
	})
}

func speechWords(text string) (words []string) {
	for word := range strings.FieldsSeq(text) {
		words = append(words, word)
	}
	return words
}

// Whatever happens to the people, the text comes as it does without them.
func TestTheTextDoesNotNeedThePeople(t *testing.T) {
	t.Parallel()
	for name, change := range map[string]func(*bench){
		"turned off": func(b *bench) { b.server.voicesOff = true },
		"no model":   func(b *bench) { b.Board.Change(func(s *State) { s.Voices.State = ModelLoading }) },
		"breaks": func(b *bench) {
			b.newVoice = func() *fakePeople { return &fakePeople{fakeSpeech: &fakeSpeech{fails: true}} }
		},
		"hangs": func(b *bench) {
			b.newVoice = func() *fakePeople { return &fakePeople{fakeSpeech: &fakeSpeech{hangs: true}} }
		},
		"BB refuses":     func(b *bench) { b.server.refusesLabels = true },
		"BB is silent":   func(b *bench) { b.server.losesLabels = true },
		"none, as usual": func(*bench) {},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			synctest.Test(t, func(t *testing.T) {
				b := newBench()
				change(b)
				_ = b.Start(b.server, "call")
				pass(60 * time.Second)
				b.server.mutex.Lock()
				before := len(b.server.lines)
				b.server.mutex.Unlock()
				b.Stop(StoppedByUser)
				pass(5 * time.Minute)
				if before < 28 || len(b.server.lines) < 30 || b.Board.State().Error != "" || len(b.server.ended) != 1 {
					t.Errorf("%d lines before Stop, %d after it, ended %v, error %q", before, len(b.server.lines), b.server.ended, b.Board.State().Error)
				}
				b.checkQuiet(t)
			})
		})
	}
}

func TestPartsOfALine(t *testing.T) {
	line := newHeardLine([]phrase{{id: 1, speaker: Them, Phrase: audio.Phrase{Samples: make([]float32, 4*speech.SampleRate)}}}, nil)
	for i := range 8 {
		line.words = append(line.words, speech.Word{Text: "word", At: float64(i) / 2})
	}
	who := func(turns ...int) (moments []int8) {
		for i := 0; i < len(turns); i += 2 {
			moments = append(moments, slices.Repeat([]int8{int8(turns[i])}, turns[i+1])...)
		}
		return moments
	}
	for name, test := range map[string]struct {
		who     []int8
		longest [speech.MostVoices]int
		words   []int
		people  []int
	}{
		"two people":              {who(0, 200, 1, 200), [8]int{900, 900}, []int{4, 4}, []int{1, 2}},
		"a cough of another":      {who(0, 200, 1, 30, 0, 170), [8]int{900, 900}, []int{8}, []int{1}},
		"a voice of a moment":     {who(0, 200, 1, 200), [8]int{900, 149}, []int{8}, []int{1}},
		"a moment, then a person": {who(2, 100, 0, 300), [8]int{900, 0, 100}, []int{8}, []int{1}},
		"nobody is a person":      {who(0, 400), [8]int{50}, nil, nil},
		"another with pauses":     {who(0, 200, 1, 30, -1, 60, 1, 30, -1, 50, 1, 30), [8]int{900, 900}, []int{4, 4}, []int{1, 2}},
		"a word of nobody":        {who(0, 200, 1, 30, -1, 70, 1, 30, -1, 70), [8]int{900, 900}, []int{4, 4}, []int{1, 2}},
		"noise":                   {who(-1, 400), [8]int{900}, nil, nil},
		"a pause of one person":   {who(0, 150, -1, 100, 0, 150), [8]int{900}, []int{8}, []int{1}},
	} {
		p := people{starts: map[int]int{1: 0}, who: test.who, voices: voices{longest: test.longest, numbers: map[int8]int{}}}
		var words, persons []int
		for _, part := range p.parts(line) {
			words, persons = append(words, part.Words), append(persons, part.Person)
		}
		if !slices.Equal(words, test.words) || !slices.Equal(persons, test.people) {
			t.Errorf("%s: words %v of people %v", name, words, persons)
		}
	}
}
