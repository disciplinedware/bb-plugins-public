package speech

import (
	"math"
	"path/filepath"
	"slices"
)

const (
	// VoiceStep is how much sound one run takes. A longer one costs less processor time and names a person later; the
	// result is as good from 5 to 27 s.
	VoiceStep     = 10 * SampleRate
	momentsAFrame = 8
	// MomentsASecond is how finely Hear answers.
	MomentsASecond = SampleRate / hop
	stepFrames     = VoiceStep / hop / momentsAFrame
	// aheadFrames are heard for a better end of the step and come again in the next one.
	aheadFrames = 4
	// Nobody speaks at a moment where each voice is less likely than not: silence, noise or music.
	Nobody = int8(-1)
)

// Voices tells the people of one call apart by NVIDIA Nemotron 3 Diarization. One goroutine uses it at a time.
type Voices struct {
	onnx     *onnx
	model    *session
	spectrum *spectrum
	memory   voiceMemory
	// sound waits from half a window before the next moment on, with its high tones raised.
	sound   []float32
	last    float32
	moments []float32
}

func LoadVoices(library, folder string, threads int) (*Voices, error) {
	o, err := loadONNX(library)
	if err != nil {
		return nil, err
	}
	model, err := o.open(filepath.Join(folder, "model.onnx"), threads, []string{"input_features", "cached_embeds", "attention_mask"}, []string{"logits", "chunk_embeds", "silence_embeds"})
	if err != nil {
		o.close()
		return nil, err
	}
	return &Voices{onnx: o, model: model, spectrum: newSpectrum(), sound: make([]float32, windowSize/2)}, nil
}

func (v *Voices) Close() {
	v.model.close()
	v.onnx.close()
}

// Hear takes the next phrase and gives, for each new 10 ms in order, the person who most probably speaks, 0 for the one
// who spoke first, or Nobody. Silence fills a phrase up to its Moments. It answers late, in steps; now asks for all that is left.
func (v *Voices) Hear(phrase []float32, now bool) ([]int8, error) {
	samples := append(slices.Clone(phrase), make([]float32, Moments(len(phrase))*hop-len(phrase))...)
	for _, sample := range samples {
		v.sound = append(v.sound, sample-emphasis*v.last)
		v.last = sample
	}
	if now {
		v.sound = append(v.sound, make([]float32, windowSize/2)...)
	}
	at := 0
	for ; at+windowSize <= len(v.sound); at += hop {
		v.moments = append(v.moments, make([]float32, bands)...)
		v.spectrum.moment(v.sound[at:at+windowSize], v.moments[len(v.moments)-bands:])
	}
	v.sound = slices.Clone(v.sound[at:])
	if now {
		v.sound, v.last = make([]float32, windowSize/2), 0
		v.moments = v.moments[:len(v.moments)/(bands*momentsAFrame)*(bands*momentsAFrame)]
	}

	var who []int8
	const frameSize = bands * momentsAFrame
	for {
		have := len(v.moments) / frameSize
		take, heard := stepFrames, stepFrames+aheadFrames
		if have < heard {
			if !now || have == 0 {
				return who, nil
			}
			take, heard = min(have, stepFrames), have
		}
		said, err := v.step(v.moments[:heard*frameSize], take)
		if err != nil {
			return who, err
		}
		who = append(who, said...)
		v.moments = slices.Clone(v.moments[take*frameSize:])
	}
}

// Moments is how many moments of 10 ms a phrase takes in the voices' time; silence fills its last frame.
func Moments(samples int) int {
	const whole = hop * momentsAFrame
	return (samples + whole - 1) / whole * momentsAFrame
}

// step runs the model on the memory and the moments, and keeps the first take frames of them.
func (v *Voices) step(moments []float32, take int) (who []int8, err error) {
	known := v.memory.kept
	again := make([]float32, 0, len(known)*soundWidth)
	for _, f := range known {
		again = append(again, f.sound...)
	}
	total := len(known) + len(moments)/bands/momentsAFrame
	mask := slices.Repeat([]int64{1}, total)
	inputs := []tensor{newTensor(moments, 1, int64(len(moments)/bands), bands), newTensor(again, 1, int64(len(known)), soundWidth), newTensor(mask, 1, int64(total))}
	err = v.model.run(inputs, func(out []handle) error {
		scores, _, err := contents[float32](v.onnx, out[0])
		if err != nil {
			return err
		}
		sounds, _, err := contents[float32](v.onnx, out[1])
		if err != nil {
			return err
		}
		silence, _, err := contents[float32](v.onnx, out[2])
		if err != nil {
			return err
		}
		voices := make([][MostVoices]float32, len(known)+take)
		for i := range voices {
			for m := range momentsAFrame {
				moment := scores[(i*momentsAFrame+m)*MostVoices:][:MostVoices]
				if i >= len(known) {
					voice := int8(best(moment))
					if moment[voice] < 0 {
						voice = Nobody
					}
					who = append(who, voice)
				}
				for person, score := range moment {
					voices[i][person] += float32(1/(1+math.Exp(-float64(score)))) / momentsAFrame
				}
			}
		}
		fresh := make([]frame, take)
		for i := range fresh {
			fresh[i] = frame{slices.Clone(sounds[i*soundWidth:][:soundWidth]), voices[len(known)+i]}
		}
		v.memory.add(voices[:len(known)], fresh, slices.Clone(silence))
		return nil
	})
	return who, err
}
