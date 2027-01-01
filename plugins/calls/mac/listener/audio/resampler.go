// Package audio turns the sound of a device into phrases.
package audio

import "math"

const (
	// crossings are the zero crossings of the filter on each side; more keep more of the high tones.
	crossings = 16
	phases    = 160
)

// Resampler changes the sample rate of a stream with a windowed sinc filter; tones the new rate cannot hold are removed.
type Resampler struct {
	From    int
	step    float64
	half    int
	filters [][]float32
	held    []float32
	// at is the place of the next output sample, in input samples from the start of held.
	at float64
}

func NewResampler(from, to int) *Resampler {
	cutoff := min(1, float64(to)/float64(from))
	half := int(math.Ceil(crossings / cutoff))
	r := &Resampler{From: from, step: float64(from) / float64(to), half: half, held: make([]float32, half), at: float64(half)}
	for phase := range phases + 1 {
		filter := make([]float64, 2*half)
		sum := 0.0
		for i := range filter {
			x := float64(i-half+1) - float64(phase)/phases
			sinc := 1.0
			if x != 0 {
				sinc = math.Sin(math.Pi*cutoff*x) / (math.Pi * cutoff * x)
			}
			filter[i] = sinc * (0.5 + 0.5*math.Cos(math.Pi*min(float64(half), math.Abs(x))/float64(half)))
			sum += filter[i]
		}
		scaled := make([]float32, len(filter))
		for i, x := range filter {
			scaled[i] = float32(x / sum)
		}
		r.filters = append(r.filters, scaled)
	}
	return r
}

func (r *Resampler) Feed(samples []float32) []float32 {
	input := append(r.held, samples...)
	var output []float32
	for ; int(r.at)+r.half < len(input); r.at += r.step {
		whole := int(r.at)
		filter := r.filters[int(math.Round((r.at-float64(whole))*phases))]
		var sum float32
		for i, x := range input[whole-r.half+1:][:len(filter)] {
			sum += filter[i] * x
		}
		output = append(output, sum)
	}
	used := max(0, int(r.at)-r.half)
	r.held = append([]float32(nil), input[used:]...)
	r.at -= float64(used)
	return output
}
