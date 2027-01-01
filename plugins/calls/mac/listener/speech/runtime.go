// Package speech turns phrases into text with GigaAM Multilingual v2 or NVIDIA Parakeet TDT 0.6B v3 and tells the people in
// them apart with NVIDIA Nemotron 3 Diarization, all run by ONNX Runtime without a C compiler.
package speech

import (
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"github.com/ebitengine/purego"
)

// apiVersion and the places in the table are those of onnxruntime_c_api.h 1.32; ONNX Runtime only adds functions at its end.
const (
	apiVersion  = 32
	tableLength = 131
)

const (
	typeFloat32       = 1
	typeInt32         = 6
	typeInt64         = 7
	optimizeAll       = 99
	logErrors         = 3
	arenaAllocator    = 1
	defaultMemoryType = 0
)

// Handles of ONNX Runtime. Its memory, never Go's.
type (
	status uintptr
	handle uintptr
	onnx   struct {
		getErrorMessage               func(status) string
		createEnv                     func(level int32, name string, env *handle) status
		createSession                 func(env handle, path string, options handle, session *handle) status
		run                           func(session, options handle, inputNames **byte, inputs *handle, inputCount uintptr, outputNames **byte, outputCount uintptr, outputs *handle) status
		createSessionOptions          func(options *handle) status
		disableCPUMemArena            func(options handle) status
		setGraphOptimization          func(options handle, level int32) status
		setIntraOpNumThreads          func(options handle, threads int32) status
		setInterOpNumThreads          func(options handle, threads int32) status
		createTensorWithData          func(memory handle, data unsafe.Pointer, bytes uintptr, shape *int64, sides uintptr, kind int32, value *handle) status
		getTensorMutableData          func(value handle, data *unsafe.Pointer) status
		getDimensionsCount            func(info handle, count *uintptr) status
		getDimensions                 func(info handle, sides *int64, count uintptr) status
		getTensorTypeAndShape         func(value handle, info *handle) status
		createCPUMemoryInfo           func(allocator, memoryType int32, memory *handle) status
		releaseEnv                    func(handle)
		releaseStatus                 func(status)
		releaseMemoryInfo             func(handle)
		releaseSession                func(handle)
		releaseValue                  func(handle)
		releaseTensorTypeAndShapeInfo func(handle)
		releaseSessionOptions         func(handle)
		addSessionConfigEntry         func(options handle, key, value string) status

		env, memory handle
	}
)

func loadONNX(library string) (*onnx, error) {
	opened, err := purego.Dlopen(library, purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return nil, err
	}
	var getBase func() *struct {
		getAPI     uintptr
		getVersion uintptr
	}
	purego.RegisterLibFunc(&getBase, opened, "OrtGetApiBase")
	var getAPI func(version uint32) *[tableLength]uintptr
	purego.RegisterFunc(&getAPI, getBase().getAPI)
	table := getAPI(apiVersion)
	if table == nil {
		return nil, fmt.Errorf("the speech runtime %s is older than version 1.%d", library, apiVersion)
	}
	o := &onnx{}
	for place, function := range map[int]any{
		2: &o.getErrorMessage, 3: &o.createEnv, 7: &o.createSession, 9: &o.run, 10: &o.createSessionOptions, 19: &o.disableCPUMemArena,
		23: &o.setGraphOptimization, 24: &o.setIntraOpNumThreads, 25: &o.setInterOpNumThreads, 49: &o.createTensorWithData,
		51: &o.getTensorMutableData, 61: &o.getDimensionsCount, 62: &o.getDimensions, 65: &o.getTensorTypeAndShape, 69: &o.createCPUMemoryInfo,
		92: &o.releaseEnv, 93: &o.releaseStatus, 94: &o.releaseMemoryInfo, 95: &o.releaseSession, 96: &o.releaseValue,
		99: &o.releaseTensorTypeAndShapeInfo, 100: &o.releaseSessionOptions, 130: &o.addSessionConfigEntry,
	} {
		purego.RegisterFunc(function, table[place])
	}
	if err := o.check(o.createEnv(logErrors, "calls", &o.env)); err != nil {
		return nil, err
	}
	if err := o.check(o.createCPUMemoryInfo(arenaAllocator, defaultMemoryType, &o.memory)); err != nil {
		o.close()
		return nil, err
	}
	return o, nil
}

func (o *onnx) check(s status) error {
	if s == 0 {
		return nil
	}
	defer o.releaseStatus(s)
	return errors.New(o.getErrorMessage(s))
}

func (o *onnx) close() {
	o.releaseMemoryInfo(o.memory)
	o.releaseEnv(o.env)
	o.memory, o.env = 0, 0
}

// session is one model with the names of what goes in and comes out, in a fixed order.
type session struct {
	onnx    *onnx
	model   handle
	inputs  []*byte
	outputs []*byte
}

func (o *onnx) open(file string, threads int, inputs, outputs []string) (*session, error) {
	var options handle
	if err := o.check(o.createSessionOptions(&options)); err != nil {
		return nil, err
	}
	defer o.releaseSessionOptions(options)
	s := &session{onnx: o, inputs: names(inputs), outputs: names(outputs)}
	if err := errors.Join(
		o.check(o.setIntraOpNumThreads(options, int32(threads))),
		o.check(o.setInterOpNumThreads(options, 1)),
		o.check(o.setGraphOptimization(options, optimizeAll)),
		// Memory goes back after each phrase instead of growing to the longest one.
		o.check(o.disableCPUMemArena(options)),
		// Waiting threads sleep: the program shares the Mac with the call itself.
		o.check(o.addSessionConfigEntry(options, "session.intra_op.allow_spinning", "0")),
		o.check(o.createSession(o.env, file, options, &s.model)),
	); err != nil {
		return nil, fmt.Errorf("opening %s: %w", file, err)
	}
	return s, nil
}

// names are C strings.
func names(words []string) []*byte {
	var list []*byte
	for _, word := range words {
		list = append(list, &append([]byte(word), 0)[0])
	}
	return list
}

func (s *session) close() {
	if s != nil {
		s.onnx.releaseSession(s.model)
		s.model = 0
	}
}

// tensor is an input. Its memory stays Go's.
type tensor struct {
	data  unsafe.Pointer
	bytes int
	kind  int32
	shape []int64
}

func newTensor[T float32 | int32 | int64](data []T, shape ...int64) tensor {
	var kind int32
	switch any(data).(type) {
	case []float32:
		kind = typeFloat32
	case []int32:
		kind = typeInt32
	case []int64:
		kind = typeInt64
	}
	return tensor{unsafe.Pointer(unsafe.SliceData(data)), len(data) * int(unsafe.Sizeof(*new(T))), kind, shape}
}

// run gives each output, valid until it returns, to read.
func (s *session) run(inputs []tensor, read func(outputs []handle) error) error {
	o := s.onnx
	// The values keep pointers to the sound after createTensorWithData returns, and C must not meet memory that Go moved.
	var pinner runtime.Pinner
	defer pinner.Unpin()
	values, outputs := make([]handle, len(inputs)), make([]handle, len(s.outputs))
	defer func() {
		for _, value := range append(values, outputs...) {
			if value != 0 {
				o.releaseValue(value)
			}
		}
	}()
	for i, in := range inputs {
		pinner.Pin(in.data)
		if err := o.check(o.createTensorWithData(o.memory, in.data, uintptr(in.bytes), unsafe.SliceData(in.shape), uintptr(len(in.shape)), in.kind, &values[i])); err != nil {
			return err
		}
	}
	for _, list := range [][]*byte{s.inputs, s.outputs} {
		for _, name := range list {
			pinner.Pin(name)
		}
	}
	if err := o.check(o.run(s.model, 0, unsafe.SliceData(s.inputs), unsafe.SliceData(values), uintptr(len(values)), unsafe.SliceData(s.outputs), uintptr(len(outputs)), unsafe.SliceData(outputs))); err != nil {
		return err
	}
	return read(outputs)
}

// contents is an output's memory; it leaves with the output, so what must stay is copied.
func contents[T float32 | int32 | int64](o *onnx, value handle) ([]T, []int64, error) {
	var info handle
	if err := o.check(o.getTensorTypeAndShape(value, &info)); err != nil {
		return nil, nil, err
	}
	defer o.releaseTensorTypeAndShapeInfo(info)
	var sides uintptr
	if err := o.check(o.getDimensionsCount(info, &sides)); err != nil {
		return nil, nil, err
	}
	shape := make([]int64, sides)
	var data unsafe.Pointer
	if err := errors.Join(o.check(o.getDimensions(info, unsafe.SliceData(shape), sides)), o.check(o.getTensorMutableData(value, &data))); err != nil {
		return nil, nil, err
	}
	n := 1
	for _, side := range shape {
		n *= int(side)
	}
	return unsafe.Slice((*T)(data), n), shape, nil
}
