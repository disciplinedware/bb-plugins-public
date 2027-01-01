package speech

import (
	"errors"
	"math"
	"os"
	"slices"
	"strings"
)

// SampleRate is the only one the models hear.
const SampleRate = 16000

// Word is one word of a text, with its marks, and when it begins, in seconds from the start of the sound.
type Word struct {
	Text string  `json:"text"`
	At   float64 `json:"at"`
}

func Text(words []Word) string {
	texts := make([]string, len(words))
	for i, word := range words {
		texts[i] = word.Text
	}
	return strings.Join(texts, " ")
}

// vocabulary holds the piece of text of each token. The last one is the blank: nothing is said.
type vocabulary []string

// readVocabulary reads a file with "piece number" on each line.
func readVocabulary(file string) (vocabulary, error) {
	lines, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var v vocabulary
	for line := range strings.Lines(string(lines)) {
		if cut := strings.LastIndexByte(line, ' '); cut > 0 {
			v = append(v, line[:cut])
		}
	}
	if len(v) == 0 {
		return nil, errors.New("the model's word list is empty")
	}
	return v, nil
}

func (v vocabulary) blank() int { return len(v) - 1 }

// add puts the piece of a token, heard at a moment in seconds, behind words. A piece like <this> is a mark of the model, no text.
func (v vocabulary) add(words []Word, token int, at float64) []Word {
	piece := v[token]
	if strings.HasPrefix(piece, "<") && strings.HasSuffix(piece, ">") {
		return words
	}
	rest, begins := strings.CutPrefix(piece, "▁")
	if begins || len(words) == 0 {
		words = append(words, Word{At: at})
	}
	words[len(words)-1].Text += rest
	return words
}

// whole leaves out words without a letter or a mark.
func whole(words []Word) []Word {
	return slices.DeleteFunc(words, func(w Word) bool { return w.Text == "" })
}

func best(scores []float32) int {
	at := 0
	for i, score := range scores {
		if score > scores[at] {
			at = i
		}
	}
	return at
}

const (
	// pauseChunk is the sound whose loudness is compared, a twentieth of a second.
	pauseChunk = SampleRate / 20
	// quieter: a pause is this many times quieter than the whole phrase. In noise nothing is, and the phrase stays whole.
	quieter = 7
	// loudestPause keeps the words of a quiet person beside a loud one: just under the loudness at which a phrase begins when nobody changed it (minRms in the plugin's settings).
	loudestPause = 0.009
)

// pauses gives the middle of each pause of that many chunks or more, with speech before and after it.
func pauses(samples []float32, chunks int) []int {
	limit := min(loudnessOf(samples)/quieter, loudestPause)
	var middles []int
	spoken, quiet := false, 0
	for at := 0; at < len(samples); at += pauseChunk {
		if loudnessOf(samples[at:min(at+pauseChunk, len(samples))]) <= limit {
			quiet++
			continue
		}
		if spoken && quiet >= chunks {
			middles = append(middles, at-quiet*pauseChunk/2)
		}
		spoken, quiet = true, 0
	}
	return middles
}

// inPieces hears each side of such a pause alone and gives the words of all of them.
func inPieces(samples []float32, chunks int, hear func([]float32) ([]Word, error)) ([]Word, error) {
	var words []Word
	from := 0
	for _, to := range append(pauses(samples, chunks), len(samples)) {
		said, err := hear(samples[from:to])
		if err != nil {
			return nil, err
		}
		for _, word := range said {
			words = append(words, Word{word.Text, word.At + float64(from)/SampleRate})
		}
		from = to
	}
	return words, nil
}

// loudnessOf is the root mean square.
func loudnessOf(samples []float32) float64 {
	sum := 0.0
	for _, x := range samples {
		sum += float64(x) * float64(x)
	}
	return math.Sqrt(sum / float64(max(1, len(samples))))
}
