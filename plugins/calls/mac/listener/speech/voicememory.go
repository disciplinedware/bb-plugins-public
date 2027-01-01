package speech

import (
	"errors"
	"math"
	"slices"
)

const (
	// MostVoices is how many people the model tells apart.
	MostVoices = 8
	soundWidth = 512
	// How the memory is filled follows the paper on Streaming Sortformer (arxiv.org/abs/2507.18446); the numbers are the model's.
	mostKept     = 264
	ownShare     = mostKept/MostVoices - 1 // one place of each voice stays silent
	enoughClear  = ownShare / 2
	latestBonus  = 0.05
	probableFrom = 0.25
)

// frame is 80 ms of sound as the model sees it, and how probably each person speaks in it.
type frame struct {
	sound  []float32
	voices [MostVoices]float32
}

// voiceMemory is what the model hears again before each new piece, so a person keeps the user's number for the whole call: the
// frames that show each voice best.
type voiceMemory struct {
	kept []frame
	// chosen: kept is no longer the beginning of the call but a choice from it.
	chosen bool
}

// add takes the new frames of a run and what the run said about the frames the memory gave it.
func (m *voiceMemory) add(again [][MostVoices]float32, fresh []frame, silence []float32) {
	if !m.chosen {
		for i := range m.kept {
			m.kept[i].voices = again[i]
		}
	}
	m.kept = append(m.kept, fresh...)
	if len(m.kept) > mostKept {
		m.choose(silence)
	}
}

// choose keeps the frames that show each voice best, grouped by person and in their order.
func (m *voiceMemory) choose(silence []float32) {
	type place struct {
		person, at int
		score      float64
	}
	var places []place
	for person := range MostVoices {
		own := make([]place, len(m.kept))
		clear := 0
		for i, f := range m.kept {
			own[i] = place{person, i, clarity(f.voices, person)}
			if own[i].score > 0 {
				clear++
			}
		}
		for i := range own {
			if own[i].score <= 0 && clear >= enoughClear {
				own[i].score = math.Inf(-1)
			}
			if i >= mostKept {
				own[i].score += latestBonus
			}
		}
		// Each person gets the user's share of the memory, also one who speaks little.
		byScore := func(a, b place) int {
			switch {
			case a.score > b.score:
				return -1
			case a.score < b.score:
				return 1
			}
			return a.at - b.at
		}
		slices.SortFunc(own, byScore)
		for i := range own[:ownShare*3/4] {
			own[i].score += 2 * math.Ln2
		}
		slices.SortFunc(own, byScore)
		for i := range own[:ownShare*3/2] {
			own[i].score += math.Ln2
		}
		places = append(append(places, own...), place{person, len(m.kept), math.Inf(1)})
	}
	slices.SortStableFunc(places, func(a, b place) int {
		switch {
		case a.score > b.score:
			return -1
		case a.score < b.score:
			return 1
		case a.person != b.person:
			return a.person - b.person
		}
		return a.at - b.at
	})
	places = slices.DeleteFunc(places[:mostKept], func(p place) bool { return math.IsInf(p.score, -1) })
	slices.SortFunc(places, func(a, b place) int {
		if a.person != b.person {
			return a.person - b.person
		}
		return a.at - b.at
	})
	kept := make([]frame, mostKept)
	for i := range kept {
		kept[i].sound = silence
		if i < len(places) && places[i].at < len(m.kept) {
			kept[i] = m.kept[places[i].at]
		}
	}
	m.kept, m.chosen = kept, true
}

// clarity is above 0 when only this person speaks, and -Inf when the user probably does not.
func clarity(voices [MostVoices]float32, person int) float64 {
	p := float64(voices[person])
	if p <= 0.5 {
		return math.Inf(-1)
	}
	score := math.Log(max(p, probableFrom)) - math.Log(max(1-p, probableFrom)) + math.Ln2
	for _, other := range voices {
		score += math.Log(max(1-float64(other), probableFrom))
	}
	return score
}

// write gives the memory as numbers: is it chosen, then each frame.
func (m *voiceMemory) write() []float32 {
	numbers := []float32{0}
	if m.chosen {
		numbers[0] = 1
	}
	for _, f := range m.kept {
		numbers = append(append(numbers, f.sound...), f.voices[:]...)
	}
	return numbers
}

func (m *voiceMemory) read(numbers []float32) error {
	const each = soundWidth + MostVoices
	if len(numbers)%each != 1 {
		return errors.New("the memory of the voices is damaged")
	}
	*m = voiceMemory{chosen: numbers[0] == 1}
	for frames := range slices.Chunk(numbers[1:], each) {
		m.kept = append(m.kept, frame{frames[:soundWidth:soundWidth], [MostVoices]float32(frames[soundWidth:])})
	}
	return nil
}
