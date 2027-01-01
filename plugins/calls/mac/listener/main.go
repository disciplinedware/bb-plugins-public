// Calls for Mac is the part of the plugin Calls that hears a call. It records only between Start and Stop on the page Calls,
// turns speech into text on this computer and sends BB only the text.
package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/model"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/speech"
)

//go:embed program.json
var programFile []byte

// program is what the page and the server must know of this program too (program.json).
type program struct {
	Version            string        `json:"version"`
	Port               int           `json:"port"`
	FirstAnswerSeconds float64       `json:"firstAnswerSeconds"`
	SpeechModels       []speechModel `json:"speechModels"`
	Voices             model.Model   `json:"voices"`
}

// platform is what differs between a Mac and the test bench on Linux.
type platform struct {
	sound listen.ISound
	// folder keeps the model and the allowed pages.
	folder  string
	library string
	asks    func(origin string) bool
}

func main() {
	if len(os.Args) == 5 && (slices.Contains([]string{speech.GigaAMProcess, speech.ParakeetProcess, speech.PeopleProcess}, os.Args[1])) {
		if err := speech.ServeProcess(os.Args[1], os.Args[2], os.Args[3], os.Args[4], os.Stdin, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	runPlatform()
}

func readProgram() program {
	var p program
	if err := json.Unmarshal(programFile, &p); err != nil {
		panic(err)
	}
	return p
}

// serve starts all that works behind the menu; it returns when the page can reach the program.
func serve(p program, on platform) (*listen.Listener, error) {
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(p.Port))
	door, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	voicesFolder := filepath.Join(on.folder, "voices", p.Voices.Revision)
	listener := &listen.Listener{
		Board: listen.NewBoard(p.Version), Sound: on.sound, FirstAnswer: time.Duration(p.FirstAnswerSeconds * float64(time.Second)),
		StartPeople: func(ctx context.Context, threads int, memory []float32) (listen.IPeople, error) {
			return speech.StartPeople(ctx, on.library, voicesFolder, threads, memory)
		},
	}
	models := &speechModels{list: p.SpeechModels, folder: filepath.Join(on.folder, "model"), file: filepath.Join(on.folder, "speech-model"), library: on.library, listener: listener}
	listener.StartSpeech = models.start
	pages, err := openAllowed(filepath.Join(on.folder, "allowed-pages.json"), on.asks)
	if err != nil {
		return nil, fmt.Errorf("reading the allowed pages: %w", err)
	}
	models.open()
	c := &control{listener: listener, models: models, host: address, allowed: pages}
	go func() {
		server := &http.Server{Handler: c.handler(), ReadHeaderTimeout: 5 * time.Second}
		log.Fatal(server.Serve(door))
	}()
	go func() {
		// A call can begin with the speech model alone, so that one gets the whole line first.
		listener.Board.Wait(func(s listen.State) bool { return s.Model.State == listen.ModelReady })
		fetchModel(context.Background(), p.Voices, voicesFolder, listener.Board, func(s *listen.State) *listen.Model { return &s.Voices })
	}()
	return listener, nil
}
