package audio

import (
	"math"
	"slices"
	"time"
)

const (
	// leadChunks of sound are kept from before the first loud one, so the first consonant of a phrase is not cut off.
	leadChunks = 3
	// noiseFactor: speech is this many times louder than the background noise.
	noiseFactor = 3
	// gapSeconds is the length of the quiet place where a phrase that is too long is cut.
	gapSeconds = 0.1
)

type PhraserSettings struct {
	SampleRate int
	// MinLoudness counts as speech: root mean square of samples between -1 and 1.
	MinLoudness      float64
	Pause            time.Duration
	MaxPhraseSeconds float64
	MinPhraseSeconds float64
}

// Phrase is what one person said without a pause. End is the end of the last word; the sound goes on for a pause after it.
type Phrase struct {
	Start, End time.Time
	Samples    []float32
}

// Phraser cuts one stream into phrases by loudness: a phrase starts above the threshold and ends after a pause.
type Phraser struct {
	settings PhraserSettings
	out      func(Phrase)
	lead     [][]float32
	samples  []float32
	start    time.Time
	speaking bool
	// Places in the phrase, in samples: sound can come late and at once, so the clock cannot tell lengths.
	firstVoice, lastVoice int
	noise                 float64
}

func NewPhraser(settings PhraserSettings, out func(Phrase)) *Phraser {
	return &Phraser{settings: settings, out: out, noise: settings.MinLoudness / noiseFactor}
}

// Feed takes a chunk that ended at end.
func (p *Phraser) Feed(chunk []float32, end time.Time) {
	if len(chunk) == 0 {
		return
	}
	sum := 0.0
	for _, x := range chunk {
		sum += float64(x) * float64(x)
	}
	loudness := math.Sqrt(sum / float64(len(chunk)))
	voiced := loudness > max(p.settings.MinLoudness, p.noise*noiseFactor)
	if !p.speaking {
		if !voiced {
			p.noise = 0.95*p.noise + 0.05*loudness
			p.lead = append(p.lead, chunk)
			p.lead = p.lead[max(0, len(p.lead)-leadChunks):]
			return
		}
		p.speaking = true
		p.samples = slices.Concat(p.lead...)
		p.lead = nil
		p.firstVoice = len(p.samples)
		p.start = end.Add(-p.length(len(p.samples) + len(chunk)))
	}
	p.samples = append(p.samples, chunk...)
	if voiced {
		p.lastVoice = len(p.samples)
	}
	if p.length(len(p.samples)-p.lastVoice) >= p.settings.Pause {
		p.Flush()
	} else if p.length(len(p.samples)).Seconds() >= p.settings.MaxPhraseSeconds {
		p.cut()
	}
}

// cut ends a phrase that is too long at its quietest moment, most often between two words; the rest begins the next one.
func (p *Phraser) cut() {
	at := quietest(p.samples, len(p.samples)/2, int(gapSeconds*float64(p.settings.SampleRate)))
	rest, start, lastVoice := slices.Clone(p.samples[at:]), p.start.Add(p.length(at)), p.lastVoice-at
	p.samples, p.lastVoice = p.samples[:at], min(p.lastVoice, at)
	p.Flush()
	p.samples, p.start, p.speaking = rest, start, true
	p.firstVoice, p.lastVoice = 0, max(0, lastVoice)
	if lastVoice > 0 { // the last word of a long phrase stays, however short it is
		p.firstVoice = -int(math.Ceil(p.settings.MinPhraseSeconds * float64(p.settings.SampleRate)))
	}
}

// quietest is the middle of the quietest gap of that many samples, not before from.
func quietest(samples []float32, from, gap int) int {
	at, least, energy := len(samples), math.Inf(1), 0.0
	for i := from; i < len(samples); i++ {
		energy += float64(samples[i]) * float64(samples[i])
		if i-from < gap-1 {
			continue
		}
		if energy < least {
			at, least = i+1-gap/2, energy
		}
		energy -= float64(samples[i+1-gap]) * float64(samples[i+1-gap])
	}
	return at
}

func (p *Phraser) length(samples int) time.Duration {
	return time.Duration(samples) * time.Second / time.Duration(p.settings.SampleRate)
}

func (p *Phraser) isPhrase() bool {
	return p.speaking && p.length(p.lastVoice-p.firstVoice).Seconds() >= p.settings.MinPhraseSeconds
}

// Speaking says whether a phrase is being said now.
func (p *Phraser) Speaking() bool { return p.isPhrase() }

// Flush ends the phrase now; one shorter than the shortest kept is dropped.
func (p *Phraser) Flush() {
	phrase, whole := Phrase{p.start, p.start.Add(p.length(p.lastVoice)), p.samples}, p.isPhrase()
	p.samples, p.speaking = nil, false
	if whole {
		p.out(phrase)
	}
}
