package speech

import (
	"math"
	"math/bits"
	"math/cmplx"
)

// The spectrum that the voices model was trained on: every 10 ms the loudness of 128 bands of pitch.
const (
	hop        = SampleRate / 100
	windowSize = 512
	hearing    = 400 // samples of the window that count
	bands      = 128
	bins       = windowSize/2 + 1
	emphasis   = 0.97
)

type spectrum struct {
	window [windowSize]float64
	bands  [bands][bins]float64
	turns  [windowSize / 2]complex128
}

func newSpectrum() *spectrum {
	s := &spectrum{}
	for i := range hearing {
		s.window[(windowSize-hearing)/2+i] = 0.5 - 0.5*math.Cos(2*math.Pi*float64(i)/(hearing-1))
	}
	for i := range s.turns {
		s.turns[i] = cmplx.Rect(1, -2*math.Pi*float64(i)/windowSize)
	}
	// Slaney's scale of pitch: straight up to 1000 Hz, logarithmic above.
	const knee, step = 15.0, 200.0 / 3
	ratio := math.Log(6.4) / 27
	hertz := func(mel float64) float64 {
		if mel < knee {
			return mel * step
		}
		return 1000 * math.Exp((mel-knee)*ratio)
	}
	top := knee + math.Log(SampleRate/2/1000.0)/ratio
	for b := range s.bands {
		edge := func(i int) float64 { return hertz(top * float64(b+i) / (bands + 1)) }
		low, middle, high := edge(0), edge(1), edge(2)
		for bin := range s.bands[b] {
			f := float64(bin) * SampleRate / windowSize
			s.bands[b][bin] = max(0, min((f-low)/(middle-low), (high-f)/(high-middle))) * 2 / (high - low)
		}
	}
	return s
}

// moment writes the bands of windowSize samples to out.
func (s *spectrum) moment(samples []float32, out []float32) {
	var x [windowSize]complex128
	const shift = bits.UintSize - 9 // 2^9 = windowSize
	for i, sample := range samples {
		x[bits.Reverse(uint(i))>>shift] = complex(float64(sample)*s.window[i], 0)
	}
	for size := 2; size <= windowSize; size *= 2 {
		for start := 0; start < windowSize; start += size {
			for i := range size / 2 {
				a, b := x[start+i], x[start+i+size/2]*s.turns[i*windowSize/size]
				x[start+i], x[start+i+size/2] = a+b, a-b
			}
		}
	}
	var power [bins]float64
	for i := range power {
		power[i] = real(x[i])*real(x[i]) + imag(x[i])*imag(x[i])
	}
	for b := range s.bands {
		sum := 0.0
		for i, share := range s.bands[b] {
			sum += share * power[i]
		}
		out[b] = float32(math.Log(sum + 1.0/(1<<24)))
	}
}
