package audio

import (
	"math"
	"testing"
	"time"
)

func tone(rate, hertz int, seconds, loud float64) []float32 {
	samples := make([]float32, int(float64(rate)*seconds))
	for i := range samples {
		samples[i] = float32(loud * math.Sin(2*math.Pi*float64(hertz)*float64(i)/float64(rate)))
	}
	return samples
}

func loudness(samples []float32) float64 {
	sum := 0.0
	for _, x := range samples {
		sum += float64(x) * float64(x)
	}
	return math.Sqrt(sum / float64(len(samples)))
}

func TestResamplerKeepsSpeechAndRemovesTonesAboveTheNewRate(t *testing.T) {
	for _, from := range []int{16000, 24000, 44100, 48000} {
		r := NewResampler(from, 16000)
		var low []float32
		for piece := tone(from, 1000, 1, 0.5); len(piece) > 0; {
			n := min(511, len(piece))
			low = append(low, r.Feed(piece[:n])...)
			piece = piece[n:]
		}
		if math.Abs(float64(len(low))-16000) > 40 || math.Abs(loudness(low[100:])-0.3535) > 0.01 {
			t.Errorf("%d Hz: %d samples, loudness %.3f", from, len(low), loudness(low[100:]))
		}
	}
	if high := NewResampler(48000, 16000).Feed(tone(48000, 12000, 1, 0.5)); loudness(high[100:]) > 0.005 {
		t.Errorf("a tone of 12 kHz stays with loudness %.4f", loudness(high[100:]))
	}
}

func TestPhraserCutsAtPausesAndKeepsTimes(t *testing.T) {
	var got []Phrase
	p := NewPhraser(PhraserSettings{SampleRate: 16000, MinLoudness: 0.01, Pause: 700 * time.Millisecond, MaxPhraseSeconds: 5, MinPhraseSeconds: 0.3}, func(phrase Phrase) { got = append(got, phrase) })
	begin := time.Unix(1000, 0)
	at := begin
	say := func(seconds, loud float64) {
		for range int(seconds * 10) {
			at = at.Add(100 * time.Millisecond)
			p.Feed(tone(16000, 300, 0.1, loud), at)
		}
	}
	say(1, 0)
	say(2, 0.3)
	say(1, 0)
	say(0.2, 0.3) // a click
	say(1, 0)
	say(4, 0.3)
	say(0.1, 0)   // a gap between two words
	say(2.9, 0.3) // longer than the longest
	if !p.Speaking() {
		t.Error("the phrase being said is not there")
	}
	p.Flush()
	want := [][2]float64{{0.7, 3}, {4.9, 9.2}, {9.2, 12.2}}
	if len(got) != len(want) {
		t.Fatalf("%d phrases", len(got))
	}
	for i, phrase := range got {
		if math.Abs(phrase.Start.Sub(begin).Seconds()-want[i][0]) > 0.31 || math.Abs(phrase.End.Sub(begin).Seconds()-want[i][1]) > 0.11 {
			t.Errorf("phrase %d from %.1f to %.1f, want %v", i, phrase.Start.Sub(begin).Seconds(), phrase.End.Sub(begin).Seconds(), want[i])
		}
	}
}

func TestALongPhraseIsCutBetweenWordsAndLosesNothing(t *testing.T) {
	var got []Phrase
	p := NewPhraser(PhraserSettings{SampleRate: 16000, MinLoudness: 0.01, Pause: 700 * time.Millisecond, MaxPhraseSeconds: 5, MinPhraseSeconds: 0.3}, func(phrase Phrase) { got = append(got, phrase) })
	at, fed := time.Unix(1000, 0), 0
	for _, piece := range [][2]float64{{4.6, 0.3}, {0.2, 0}, {0.2, 0.3}, {0.7, 0}} { // the last word is shorter than the shortest phrase
		for sound := tone(16000, 300, piece[0], piece[1]); len(sound) > 0; sound = sound[320:] {
			at, fed = at.Add(20*time.Millisecond), fed+320
			p.Feed(sound[:320], at)
		}
	}
	if len(got) != 2 {
		t.Fatalf("%d phrases, want the long one and its last word", len(got))
	}
	if cut := float64(len(got[0].Samples)) / 16000; cut < 4.6 || cut > 4.8 {
		t.Errorf("cut at %.2f s, not in the gap", cut)
	}
	if n := len(got[0].Samples) + len(got[1].Samples); n != fed {
		t.Errorf("%d samples of %d", n, fed)
	}
	if !got[1].Start.Equal(got[0].Start.Add(time.Duration(len(got[0].Samples)) * time.Second / 16000)) {
		t.Error("the second phrase does not begin where the first was cut")
	}
}
