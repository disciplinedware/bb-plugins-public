package speech

import (
	"encoding/binary"
	"errors"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// Needs a real model: CALLS_ORT (the runtime's library), CALLS_PROCESS (gigaam or parakeet), CALLS_MODEL (its folder), CALLS_WAV (16 kHz, 16 bits, one channel).
func TestRecognizesARecording(t *testing.T) {
	library, model, wav := os.Getenv("CALLS_ORT"), os.Getenv("CALLS_MODEL"), os.Getenv("CALLS_WAV")
	if library == "" || model == "" || wav == "" {
		t.Skip("no model given")
	}
	data, err := os.ReadFile(wav)
	if err != nil {
		t.Fatal(err)
	}
	data = data[44:]
	samples := make([]float32, len(data)/2)
	for i := range samples {
		samples[i] = float32(int16(binary.LittleEndian.Uint16(data[i*2:]))) / math.MaxInt16
	}
	began := time.Now()
	work, closeModel, err := load(os.Getenv("CALLS_PROCESS"), library, model, "4")
	if err != nil {
		t.Fatal(err)
	}
	recognize := func(samples []float32) ([]Word, error) {
		said, err := work(next, samples)
		return said.Words, err
	}
	defer func() {
		closeModel()
		t.Logf("after Close, memory %s", memory())
	}()
	t.Logf("loaded in %s, memory %s", time.Since(began).Round(time.Millisecond), memory())
	// Each on a new goroutine: its small stack grows, and moves, during the calls into C.
	first := ""
	for i := range 12 {
		done := make(chan string)
		go func() {
			words, err := recognize(samples[:min(len(samples), 2*SampleRate)])
			if err != nil {
				t.Error(err)
			}
			done <- Text(words)
		}()
		if text := <-done; i == 0 {
			first = text
		} else if text != first {
			t.Fatal("the same sound gave another text")
		}
	}
	for _, seconds := range []int{3, 8, 15} {
		began := time.Now()
		words, err := recognize(samples[:min(len(samples), seconds*SampleRate)])
		if err != nil {
			t.Fatal(err)
		}
		for i, word := range words {
			if word.At > float64(seconds) || i > 0 && word.At < words[i-1].At {
				t.Errorf("word %d begins at %g s", i, word.At)
			}
		}
		text := Text(words)
		t.Logf("%d s of sound in %s, %d words, memory %s", seconds, time.Since(began).Round(time.Millisecond), len(strings.Fields(text)), memory())
		if text == "" {
			t.Fatal("no text")
		}
		if out := os.Getenv("CALLS_TEXT"); out != "" {
			if err := os.WriteFile(out, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func memory() string {
	status, _ := os.ReadFile("/proc/self/status")
	for line := range strings.Lines(string(status)) {
		if rest, ok := strings.CutPrefix(line, "VmRSS:"); ok {
			return strings.TrimSpace(rest)
		}
	}
	return "unknown"
}

func TestPiecesBecomeWords(t *testing.T) {
	v := vocabulary{"▁Hel", "lo", ",", "▁", "<unk>", "wor", "ld", "<blk>"}
	var words []Word
	for i, token := range []int{4, 5, 6, 0, 1, 2, 3} {
		words = v.add(words, token, float64(i))
	}
	words = whole(words)
	if Text(words) != "world Hello," || words[0].At != 1 || words[1].At != 3 {
		t.Errorf("%+v", words)
	}
	if v.blank() != 7 {
		t.Error("the blank is the last token")
	}
}

// sound is speech and pause by turns, each so many chunks long.
func sound(noise float32, lengths ...int) (samples []float32) {
	for i, n := range lengths {
		for at := range n * pauseChunk {
			x := noise
			if i%2 == 0 {
				x = 0.1
			}
			samples = append(samples, x*float32(1-2*(at%2)))
		}
	}
	return samples
}

func TestEachSideOfAPauseIsHeardAlone(t *testing.T) {
	var heard []int
	words, err := inPieces(sound(0.001, 10, 4, 10), 4, func(samples []float32) ([]Word, error) {
		heard = append(heard, len(samples))
		return []Word{{"word", 0.5}}, nil
	})
	if err != nil || !slices.Equal(heard, []int{12 * pauseChunk, 12 * pauseChunk}) || !slices.Equal(words, []Word{{"word", 0.5}, {"word", 1.1}}) {
		t.Errorf("%v, %v, %v", heard, words, err)
	}
	broken := errors.New("broken")
	if _, err := inPieces(sound(0.001, 10, 4, 10), 4, func([]float32) ([]Word, error) { return nil, broken }); err != broken {
		t.Errorf("the error is lost: %v", err)
	}
}

func TestPausesInsideAPhrase(t *testing.T) {
	for name, c := range map[string]struct {
		samples []float32
		want    []int
	}{
		"a pause that is long enough, one that is not": {sound(0.001, 10, 4, 10, 3, 10), []int{12 * pauseChunk}},
		"the pause at the end is no place to cut":      {sound(0.001, 10, 7), nil},
		"noise as loud as a third of the speech":       {sound(0.03, 10, 5, 10), nil},
		"a quiet person after a loud one":              {sound(0.0095, 10, 9, 10), nil},
		"nothing":                                      {nil, nil},
	} {
		if got := pauses(c.samples, 4); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}

func TestGigaAMPauseIsFoundWhereverItBegins(t *testing.T) {
	for _, offset := range []int{0, 1, pauseChunk / 2, pauseChunk - 1} {
		speech := sound(0, 20)
		phrase := func(pause int) []float32 {
			return slices.Concat(speech, speech[:offset], make([]float32, pause), speech)
		}
		if got := pauses(phrase(SampleRate*4/10), gigaamPauseChunks); len(got) != 1 {
			t.Errorf("0.4 s of quiet, %d samples after a chunk began: %d pauses, want 1", offset, len(got))
		}
		if got := pauses(phrase(SampleRate*3/10), gigaamPauseChunks); len(got) != 0 {
			t.Errorf("0.3 s of quiet, %d samples after a chunk began: %d pauses, want none", offset, len(got))
		}
	}
}
