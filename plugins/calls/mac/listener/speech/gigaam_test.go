package speech

import (
	"math"
	"testing"
)

// A tone of 1000 Hz is loudest in the band around it, and silence is at the floor, for each moment of 10 ms.
func TestLoudnessOfATone(t *testing.T) {
	tone := make([]float32, SampleRate/10)
	for i := range tone {
		tone[i] = float32(0.5 * math.Sin(2*math.Pi*1000*float64(i)/SampleRate))
	}
	l := newLoudness()
	heard, moments := l.of(tone)
	if moments != 9 || len(heard) != wordBands*moments {
		t.Fatalf("%d moments, %d values", moments, len(heard))
	}
	loudest := 0
	for b := range wordBands {
		if heard[b*moments+4] > heard[loudest*moments+4] {
			loudest = b
		}
	}
	// The number comes from the reference, onnx-asr 0.13.0.
	if value := heard[loudest*moments+4]; loudest != 22 || math.Abs(float64(value)-7.383793) > 1e-3 {
		t.Errorf("band %d, %g", loudest, value)
	}
	if silence, _ := l.of(make([]float32, wordWindow)); math.Abs(float64(silence[0])-math.Log(1e-9)) > 1e-3 {
		t.Errorf("silence is %g", silence[0])
	}
	if _, none := l.of(tone[:wordWindow-1]); none != 0 {
		t.Error("a sound shorter than one window has a moment")
	}
}
