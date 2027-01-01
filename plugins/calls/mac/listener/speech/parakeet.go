package speech

import (
	"errors"
	"path/filepath"
	"slices"
)

const (
	// parakeetTokensPerStep is the most tokens at one moment of sound; more means the decoder is stuck.
	parakeetTokensPerStep = 10
	// parakeetStepSeconds is the sound of one step of the decoder.
	parakeetStepSeconds = 0.08
	parakeetStateLayers = 2
	parakeetStateWidth  = 640
)

// Parakeet is NVIDIA Parakeet TDT 0.6B v3. It holds the model in memory until Close. One goroutine uses it at a time.
type Parakeet struct {
	onnx                       *onnx
	features, encoder, decoder *session
	vocabulary                 vocabulary
}

// LoadParakeet opens the model's int8 files in folder. threads bounds the processor cores of one phrase.
func LoadParakeet(library, folder string, threads int) (*Parakeet, error) {
	words, err := readVocabulary(filepath.Join(folder, "vocab.txt"))
	if err != nil {
		return nil, err
	}
	p := &Parakeet{vocabulary: words}
	if p.onnx, err = loadONNX(library); err != nil {
		return nil, err
	}
	var features, encoder, decoder error
	p.features, features = p.onnx.open(filepath.Join(folder, "nemo128.onnx"), 1, []string{"waveforms", "waveforms_lens"}, []string{"features", "features_lens"})
	p.encoder, encoder = p.onnx.open(filepath.Join(folder, "encoder-model.int8.onnx"), threads, []string{"audio_signal", "length"}, []string{"outputs", "encoded_lengths"})
	p.decoder, decoder = p.onnx.open(filepath.Join(folder, "decoder_joint-model.int8.onnx"), 1, []string{"encoder_outputs", "targets", "target_length", "input_states_1", "input_states_2"}, []string{"outputs", "output_states_1", "output_states_2"})
	if err := errors.Join(features, encoder, decoder); err != nil {
		p.Close()
		return nil, err
	}
	return p, nil
}

// Close gives the memory back.
func (p *Parakeet) Close() {
	p.features.close()
	p.encoder.close()
	p.decoder.close()
	p.onnx.close()
}

// Recognize gives what is said in samples, one channel at SampleRate.
func (p *Parakeet) Recognize(samples []float32) ([]Word, error) {
	if len(samples) == 0 {
		return nil, nil
	}
	var sound []float32
	var width, steps, end int
	err := p.features.run([]tensor{newTensor(samples, 1, int64(len(samples))), newTensor([]int64{int64(len(samples))}, 1)}, func(out []handle) error {
		heard, shape, err := contents[float32](p.onnx, out[0])
		if err != nil {
			return err
		}
		length, _, err := contents[int64](p.onnx, out[1])
		if err != nil {
			return err
		}
		return p.encoder.run([]tensor{newTensor(heard, shape...), newTensor(slices.Clone(length), 1)}, func(out []handle) error {
			encoded, shape, err := contents[float32](p.onnx, out[0])
			if err != nil {
				return err
			}
			length, _, err := contents[int64](p.onnx, out[1])
			if err != nil {
				return err
			}
			width, steps = int(shape[1]), int(shape[2])
			end = min(steps, int(length[0]))
			sound = slices.Clone(encoded)
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return p.decode(sound, width, steps, end)
}

func (p *Parakeet) decode(sound []float32, width, steps, end int) ([]Word, error) {
	blank := p.vocabulary.blank()
	last, atThisStep := blank, 0
	state1, state2 := make([]float32, parakeetStateLayers*parakeetStateWidth), make([]float32, parakeetStateLayers*parakeetStateWidth)
	moment := make([]float32, width)
	var words []Word
	for step := 0; step < end; {
		for i := range moment {
			moment[i] = sound[i*steps+step]
		}
		var token, skip int
		err := p.decoder.run([]tensor{
			newTensor(moment, 1, int64(width), 1), newTensor([]int32{int32(last)}, 1, 1), newTensor([]int32{1}, 1),
			newTensor(state1, parakeetStateLayers, 1, parakeetStateWidth), newTensor(state2, parakeetStateLayers, 1, parakeetStateWidth),
		}, func(out []handle) error {
			scores, _, err := contents[float32](p.onnx, out[0])
			if err != nil {
				return err
			}
			token, skip = best(scores[:len(p.vocabulary)]), best(scores[len(p.vocabulary):])
			if token == blank {
				return nil
			}
			next1, _, err1 := contents[float32](p.onnx, out[1])
			next2, _, err2 := contents[float32](p.onnx, out[2])
			state1, state2 = slices.Clone(next1), slices.Clone(next2)
			return errors.Join(err1, err2)
		})
		if err != nil {
			return nil, err
		}
		if token != blank {
			last = token
			atThisStep++
			words = p.vocabulary.add(words, token, float64(step)*parakeetStepSeconds)
		}
		if skip > 0 || token == blank || atThisStep >= parakeetTokensPerStep {
			step += max(1, skip)
			atThisStep = 0
		}
	}
	return whole(words), nil
}
