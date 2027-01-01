//go:build !darwin

// The test bench: the same program on Linux, with two WAV files in place of the microphone and the sound of the Mac.

package main

import (
	"context"
	"encoding/binary"
	"errors"
	"flag"
	"log"
	"math"
	"os"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
)

type benchSound struct{ microphone, call string }

type benchStream struct{ stop chan struct{} }

func (benchStream) Changed() bool { return false }
func (b benchStream) Close() error {
	close(b.stop)
	return nil
}

func (b benchSound) OpenMicrophone(_ context.Context, out func([]float32, int)) (listen.IStream, error) {
	return play(b.microphone, out)
}
func (b benchSound) OpenCallSound(_ context.Context, out func([]float32, int)) (listen.IStream, error) {
	return play(b.call, out)
}
func (benchSound) KeepAwake() func() { return func() {} }

// play gives a file of 16 bits and one channel at the speed of life, then near silence.
func play(file string, out func([]float32, int)) (listen.IStream, error) {
	if file == "" {
		return nil, errors.New("no file given")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	rate := int(binary.LittleEndian.Uint32(data[24:]))
	data = data[44:]
	s := benchStream{make(chan struct{})}
	go func() {
		piece := rate / 100
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		begun, given := time.Now(), 0
		for {
			select {
			case <-s.stop:
				return
			case <-tick.C:
			}
			for ; time.Duration(given)*10*time.Millisecond < time.Since(begun); given++ {
				samples := make([]float32, piece)
				for i := range samples {
					samples[i] = 1e-5
					if at := 2 * (given*piece + i); at+2 <= len(data) {
						samples[i] = float32(int16(binary.LittleEndian.Uint16(data[at:]))) / math.MaxInt16
					}
				}
				out(samples, rate)
			}
		}
	}()
	return s, nil
}

func runPlatform() {
	microphone := flag.String("microphone", "", "WAV file of the user")
	call := flag.String("call", "", "WAV file of the others")
	folder := flag.String("folder", "", "folder of the model and the allowed pages")
	library := flag.String("library", "", "libonnxruntime.so")
	allow := flag.Bool("allow", false, "answer Allow to each page")
	think := flag.Duration("think", 0, "time before that answer")
	flag.Parse()
	if _, err := serve(readProgram(), platform{
		sound: benchSound{*microphone, *call}, folder: *folder, library: *library,
		asks: func(origin string) bool {
			time.Sleep(*think)
			log.Printf("allow %s: %t", origin, *allow)
			return *allow
		},
	}); err != nil {
		log.Fatal(err)
	}
	log.Print("ready")
	select {}
}
