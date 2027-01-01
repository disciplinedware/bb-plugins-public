package speech

import (
	"encoding/binary"
	"math"
	"os"
	"slices"
	"testing"
	"time"
)

// Needs the real model: CALLS_ORT, CALLS_VOICES (its folder), CALLS_SOUND (32-bit floats, 16 kHz) and CALLS_WHO (one byte for each 10 ms: who the reference hears).
// Where the reference names a voice and this code hears Nobody, the moment does not count.
func TestTellsPeopleApart(t *testing.T) {
	library, folder := os.Getenv("CALLS_ORT"), os.Getenv("CALLS_VOICES")
	if library == "" || folder == "" {
		t.Skip("no model given")
	}
	data, err := os.ReadFile(os.Getenv("CALLS_SOUND"))
	if err != nil {
		t.Fatal(err)
	}
	want, err := os.ReadFile(os.Getenv("CALLS_WHO"))
	if err != nil {
		t.Fatal(err)
	}
	samples := make([]float32, len(data)/4)
	for i := range samples {
		samples[i] = math.Float32frombits(binary.LittleEndian.Uint32(data[i*4:]))
	}
	v, err := LoadVoices(library, folder, 3)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	began, who := time.Now(), []int8(nil)
	for piece := range slices.Chunk(samples, 15*hop*momentsAFrame) {
		said, err := v.Hear(piece, false)
		if err != nil {
			t.Fatal(err)
		}
		who = append(who, said...)
	}
	said, err := v.Hear(nil, true)
	if err != nil {
		t.Fatal(err)
	}
	who = append(who, said...)
	same, sure := 0, 0
	for i := range min(len(who), len(want)) {
		if who[i] == Nobody {
			continue
		}
		sure++
		if who[i] == int8(want[i]) {
			same++
		}
	}
	t.Logf("%d s in %s, memory %s: %d moments, the reference %d, somebody speaks in %d, the same in %.2f %% of them", len(samples)/SampleRate, time.Since(began).Round(time.Millisecond), memory(), len(who), len(want), sure, 100*float64(same)/float64(sure))
	if len(who) != len(want) || sure < len(want)*7/10 || float64(same) < 0.99*float64(sure) {
		t.Error("not what the reference hears")
	}
}

func TestVoiceMemoryKeepsWhoSpeaksLittle(t *testing.T) {
	talk := func(person, count int) (list []frame) {
		for range count {
			f := frame{sound: []float32{float32(person)}}
			f.voices[person] = 0.95
			list = append(list, f)
		}
		return
	}
	silence := []float32{-1}
	var m voiceMemory
	m.add(nil, talk(1, 20), silence)
	for range 30 {
		again := make([][MostVoices]float32, len(m.kept))
		for i, f := range m.kept {
			again[i] = f.voices
		}
		m.add(again, talk(0, stepFrames), silence)
	}
	count := map[float32]int{}
	for _, f := range m.kept {
		count[f.sound[0]]++
	}
	if len(m.kept) != mostKept || count[1] != 20 || count[0] < 200 {
		t.Errorf("%d kept: %v", len(m.kept), count)
	}
}
