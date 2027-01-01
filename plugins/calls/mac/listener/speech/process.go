package speech

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"sync"
	"unsafe"
)

// Each model works in a process of its own, because its memory comes back only when the process ends. The program starts
// itself with one of these arguments, the runtime's library, the model's folder and the number of threads.
const (
	GigaAMProcess   = "gigaam"
	ParakeetProcess = "parakeet"
	PeopleProcess   = "people"
)

// The requests of the two processes. Each comes with samples, or, for remember, with the memory of an earlier process.
const (
	next uint32 = iota
	// nextNow asks for the people up to the end of the samples.
	nextNow
	remember
	// recall asks for the memory.
	recall
)

type answer struct {
	Words  []Word `json:"words,omitempty"`
	People []int8 `json:"people,omitempty"`
	Memory []byte `json:"memory,omitempty"`
	Error  string `json:"error,omitempty"`
}

// ServeProcess is the whole life of such a process: it answers each request from in until in ends.
func ServeProcess(kind, library, folder, threads string, in io.Reader, out io.Writer) error {
	// The system's allocator keeps freed memory for each thread, and Go moves this work between threads: without the lock the
	// process grows with each phrase.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	write := json.NewEncoder(out)
	work, closeModel, err := load(kind, library, folder, threads)
	if err != nil {
		_ = write.Encode(answer{Error: err.Error()})
		return err
	}
	defer closeModel()
	if err := write.Encode(answer{}); err != nil {
		return err
	}
	for {
		var head [2]uint32
		if err := binary.Read(in, binary.LittleEndian, &head); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		samples := make([]float32, head[1])
		if _, err := io.ReadFull(in, bytesOf(samples)); err != nil {
			return err
		}
		said, err := work(head[0], samples)
		if err != nil {
			said.Error = err.Error()
		}
		if err := write.Encode(said); err != nil {
			return err
		}
	}
}

func load(kind, library, folder, threads string) (work func(request uint32, samples []float32) (answer, error), closeModel func(), err error) {
	count, err := strconv.Atoi(threads)
	if err != nil {
		return nil, nil, err
	}
	switch kind {
	case GigaAMProcess:
		g, err := LoadGigaAM(library, folder, count)
		if err != nil {
			return nil, nil, err
		}
		return wordsFrom(g.Recognize), g.Close, nil
	case ParakeetProcess:
		p, err := LoadParakeet(library, folder, count)
		if err != nil {
			return nil, nil, err
		}
		return wordsFrom(p.Recognize), p.Close, nil
	case PeopleProcess:
		v, err := LoadVoices(library, folder, count)
		if err != nil {
			return nil, nil, err
		}
		return func(request uint32, samples []float32) (answer, error) {
			switch request {
			case remember:
				return answer{}, v.memory.read(samples)
			case recall:
				return answer{Memory: bytesOf(v.memory.write())}, nil
			}
			people, err := v.Hear(samples, request == nextNow)
			return answer{People: people}, err
		}, v.Close, nil
	}
	return nil, nil, fmt.Errorf("unknown process %q", kind)
}

func wordsFrom(recognize func([]float32) ([]Word, error)) func(uint32, []float32) (answer, error) {
	return func(_ uint32, samples []float32) (answer, error) {
		words, err := recognize(samples)
		return answer{Words: words}, err
	}
}

func bytesOf(samples []float32) []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(unsafe.SliceData(samples))), 4*len(samples))
}

// process is a running one, seen from the program. One goroutine uses it at a time; Close may come from any.
type process struct {
	command *exec.Cmd
	in      io.WriteCloser
	out     *json.Decoder
	closing sync.Once
}

// startProcess returns once the model is in memory. When ctx ends before, the process ends too.
func startProcess(ctx context.Context, kind, library, folder string, threads int) (*process, error) {
	program, err := os.Executable()
	if err != nil {
		return nil, err
	}
	arguments := []string{program, kind, library, folder, strconv.Itoa(threads)}
	if kind == PeopleProcess {
		// On a busy computer the text comes first.
		arguments = append([]string{"/usr/bin/nice", "-n", "10"}, arguments...)
	}
	command := exec.Command(arguments[0], arguments[1:]...)
	command.Stderr = log.Writer()
	in, err := command.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := command.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := command.Start(); err != nil {
		return nil, err
	}
	p := &process{command: command, in: in, out: json.NewDecoder(bufio.NewReader(out))}
	keep := context.AfterFunc(ctx, p.Close)
	_, err = p.answer()
	if !keep() {
		err = context.Cause(ctx)
	}
	if err != nil {
		p.Close()
		return nil, fmt.Errorf("the model of the process %q does not start: %w", kind, err)
	}
	return p, nil
}

func (p *process) answer() (answer, error) {
	var a answer
	if err := p.out.Decode(&a); err != nil {
		return a, fmt.Errorf("the process ended: %w", err)
	}
	if a.Error != "" {
		return a, errors.New(a.Error)
	}
	return a, nil
}

func (p *process) ask(request uint32, samples []float32) (answer, error) {
	if err := binary.Write(p.in, binary.LittleEndian, [2]uint32{request, uint32(len(samples))}); err != nil {
		return answer{}, err
	}
	if _, err := p.in.Write(bytesOf(samples)); err != nil {
		return answer{}, err
	}
	return p.answer()
}

// Close ends the process at once, also in the middle of a phrase.
func (p *process) Close() {
	p.closing.Do(func() {
		_ = p.command.Process.Kill()
		_ = p.command.Wait()
	})
}

// Words turns speech into text.
type Words struct{ *process }

// StartWords runs the model whose files are in folder; kind is GigaAMProcess or ParakeetProcess.
func StartWords(ctx context.Context, kind, library, folder string, threads int) (Words, error) {
	p, err := startProcess(ctx, kind, library, folder, threads)
	return Words{p}, err
}

func (w Words) Recognize(samples []float32) ([]Word, error) {
	a, err := w.ask(next, samples)
	return a.Words, err
}

// People tells the people of a call apart, as Voices does.
type People struct{ *process }

// StartPeople goes on from the memory of an earlier process, so its people keep their numbers.
func StartPeople(ctx context.Context, library, folder string, threads int, memory []float32) (People, error) {
	p, err := startProcess(ctx, PeopleProcess, library, folder, threads)
	if err != nil || len(memory) == 0 {
		return People{p}, err
	}
	defer context.AfterFunc(ctx, p.Close)()
	if _, err := p.ask(remember, memory); err != nil {
		p.Close()
		return People{}, err
	}
	return People{p}, nil
}

func (v People) Hear(phrase []float32, now bool) ([]int8, error) {
	request := next
	if now {
		request = nextNow
	}
	a, err := v.ask(request, phrase)
	return a.People, err
}

// Memory is how each voice sounds, for a later process.
func (v People) Memory() ([]float32, error) {
	a, err := v.ask(recall, nil)
	if err != nil {
		return nil, err
	}
	memory := make([]float32, len(a.Memory)/4)
	copy(bytesOf(memory), a.Memory)
	return memory, nil
}
