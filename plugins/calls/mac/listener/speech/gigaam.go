package speech

import (
	"errors"
	"math"
	"path/filepath"
	"slices"
)

const (
	// gigaamTokensPerStep is the most tokens at one moment of sound; the model was made with it.
	gigaamTokensPerStep = 3
	// gigaamStepSeconds is the sound of one step of the decoder.
	gigaamStepSeconds = 0.04
	gigaamStateWidth  = 320
	// gigaamLanguages is the length of the input that names the language. Only its first place set: the model finds it itself.
	gigaamLanguages = 32
	// gigaamPauseChunks is a pause after which the model often leaves out the first words, so each side of it is heard alone: 0.35 s, so one of 0.4 s is always found.
	gigaamPauseChunks = 7
)

// GigaAM is GigaAM Multilingual v2. It holds the model in memory until Close. One goroutine uses it at a time.
type GigaAM struct {
	onnx                    *onnx
	encoder, decoder, joint *session
	vocabulary              vocabulary
	loudness                *loudness
}

// LoadGigaAM opens the model's int8 files in folder. threads bounds the processor cores of one phrase.
func LoadGigaAM(library, folder string, threads int) (*GigaAM, error) {
	words, err := readVocabulary(filepath.Join(folder, "multilingual_v2_rnnt_e2e_vocab.txt"))
	if err != nil {
		return nil, err
	}
	g := &GigaAM{vocabulary: words, loudness: newLoudness()}
	if g.onnx, err = loadONNX(library); err != nil {
		return nil, err
	}
	var encoder, decoder, joint error
	g.encoder, encoder = g.onnx.open(filepath.Join(folder, "multilingual_v2_rnnt_encoder.int8.onnx"), threads, []string{"audio_signal", "length", "language_vector"}, []string{"encoded", "encoded_len"})
	g.decoder, decoder = g.onnx.open(filepath.Join(folder, "multilingual_v2_rnnt_e2e_decoder.int8.onnx"), 1, []string{"x", "h.1", "c.1"}, []string{"dec", "h", "c"})
	g.joint, joint = g.onnx.open(filepath.Join(folder, "multilingual_v2_rnnt_e2e_joint.int8.onnx"), 1, []string{"enc", "dec"}, []string{"joint"})
	if err := errors.Join(encoder, decoder, joint); err != nil {
		g.Close()
		return nil, err
	}
	return g, nil
}

// Close gives the memory back.
func (g *GigaAM) Close() {
	g.encoder.close()
	g.decoder.close()
	g.joint.close()
	g.onnx.close()
}

// Recognize gives what is said in samples, one channel at SampleRate.
func (g *GigaAM) Recognize(samples []float32) ([]Word, error) {
	return inPieces(samples, gigaamPauseChunks, g.recognize)
}

func (g *GigaAM) recognize(samples []float32) ([]Word, error) {
	heard, moments := g.loudness.of(samples)
	if moments == 0 {
		return nil, nil
	}
	language := make([]float32, gigaamLanguages)
	language[0] = 1
	var sound []float32
	var width, steps, end int
	err := g.encoder.run([]tensor{
		newTensor(heard, 1, wordBands, int64(moments)), newTensor([]int64{int64(moments)}, 1), newTensor(language, 1, gigaamLanguages),
	}, func(out []handle) error {
		encoded, shape, err := contents[float32](g.onnx, out[0])
		if err != nil {
			return err
		}
		length, _, err := contents[int32](g.onnx, out[1])
		if err != nil {
			return err
		}
		width, steps = int(shape[1]), int(shape[2])
		end = min(steps, int(length[0]))
		sound = slices.Clone(encoded)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return g.decode(sound, width, steps, end)
}

func (g *GigaAM) decode(sound []float32, width, steps, end int) ([]Word, error) {
	blank := g.vocabulary.blank()
	hidden, cell := make([]float32, gigaamStateWidth), make([]float32, gigaamStateWidth)
	var said []float32
	// follow tells the decoder which token was the last one.
	follow := func(token int) error {
		return g.decoder.run([]tensor{newTensor([]int64{int64(token)}, 1, 1), newTensor(hidden, 1, 1, gigaamStateWidth), newTensor(cell, 1, 1, gigaamStateWidth)}, func(out []handle) error {
			for i, keep := range []*[]float32{&said, &hidden, &cell} {
				values, _, err := contents[float32](g.onnx, out[i])
				if err != nil {
					return err
				}
				*keep = slices.Clone(values)
			}
			return nil
		})
	}
	if err := follow(blank); err != nil {
		return nil, err
	}
	moment := make([]float32, width)
	var words []Word
	for step := range end {
		for i := range moment {
			moment[i] = sound[i*steps+step]
		}
		for range gigaamTokensPerStep {
			token := blank
			err := g.joint.run([]tensor{newTensor(moment, 1, int64(width), 1), newTensor(said, 1, gigaamStateWidth, 1)}, func(out []handle) error {
				scores, _, err := contents[float32](g.onnx, out[0])
				if err == nil {
					token = best(scores)
				}
				return err
			})
			if err != nil {
				return nil, err
			}
			if token == blank {
				break
			}
			if err := follow(token); err != nil {
				return nil, err
			}
			words = g.vocabulary.add(words, token, float64(step)*gigaamStepSeconds)
		}
	}
	return whole(words), nil
}

// The sound as the words model was trained on it: every 10 ms the loudness of 64 bands of pitch in the next 20 ms.
const (
	wordWindow = SampleRate / 50
	wordBands  = 64
	wordBins   = wordWindow/2 + 1
)

type loudness struct {
	window, cos, sin [wordWindow]float64
	bands            [wordBands][wordBins]float64
}

func newLoudness() *loudness {
	l := &loudness{}
	for i := range wordWindow {
		l.sin[i], l.cos[i] = math.Sincos(2 * math.Pi * float64(i) / wordWindow)
		l.window[i] = 0.5 - 0.5*l.cos[i]
	}
	// The HTK scale of pitch.
	top := math.Log10(1 + SampleRate/2/700.0)
	edge := func(i int) float64 { return 700 * (math.Pow(10, top*float64(i)/(wordBands+1)) - 1) }
	for b := range l.bands {
		low, middle, high := edge(b), edge(b+1), edge(b+2)
		for bin := range l.bands[b] {
			f := float64(bin) * SampleRate / wordWindow
			l.bands[b][bin] = max(0, min((f-low)/(middle-low), (high-f)/(high-middle)))
		}
	}
	return l
}

// of gives band after band, each with one value for every moment.
func (l *loudness) of(samples []float32) (heard []float32, moments int) {
	if len(samples) < wordWindow {
		return nil, 0
	}
	moments = (len(samples)-wordWindow)/hop + 1
	heard = make([]float32, wordBands*moments)
	var part [wordWindow]float64
	var power [wordBins]float64
	for moment := range moments {
		for i := range part {
			part[i] = float64(samples[moment*hop+i]) * l.window[i]
		}
		for bin := range power {
			var re, im float64
			turn := 0
			for _, value := range part {
				re += value * l.cos[turn]
				im += value * l.sin[turn]
				if turn += bin; turn >= wordWindow {
					turn -= wordWindow
				}
			}
			power[bin] = re*re + im*im
		}
		for b := range l.bands {
			sum := 0.0
			for bin, share := range l.bands[b] {
				sum += share * power[bin]
			}
			heard[b*moments+moment] = float32(math.Log(min(max(sum, 1e-9), 1e9)))
		}
	}
	return heard, moments
}
