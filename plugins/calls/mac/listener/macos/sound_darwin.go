//go:build darwin

// Package macos is what the program needs from a Mac: its sound, its menu bar and its questions to the user.
package macos

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
)

// Values of Core Audio's AudioHardware.h and AudioHardwareTapping.h.
const (
	systemObject       = 1
	scopeGlobal        = 'g'<<24 | 'l'<<16 | 'o'<<8 | 'b'
	defaultInputDevice = 'd'<<24 | 'I'<<16 | 'n'<<8 | ' '
	scopeInput         = 'i'<<24 | 'n'<<16 | 'p'<<8 | 't'
	deviceStreamFormat = 's'<<24 | 'f'<<16 | 'm'<<8 | 't'
	tapFormat          = 't'<<24 | 'f'<<16 | 'm'<<8 | 't'
	linearPCM          = 'l'<<24 | 'p'<<16 | 'c'<<8 | 'm'
	floatSamples       = 1 // kAudioFormatFlagIsFloat
	tapUID             = 't'<<24 | 'u'<<16 | 'i'<<8 | 'd'
	aggregateTapList   = 't'<<24 | 'a'<<16 | 'p'<<8 | '#'
)

// streamFormat mirrors AudioStreamBasicDescription.
type streamFormat struct {
	SampleRate                                                              float64
	Format, Flags, PacketBytes, PacketFrames, FrameBytes, Channels, Bits, _ uint32
}

// audioBuffer and audioBufferList mirror Core Audio's AudioBuffer and AudioBufferList.
type audioBuffer struct {
	Channels uint32
	Bytes    uint32
	Data     unsafe.Pointer
}
type audioBufferList struct {
	Count   uint32
	_       uint32
	Buffers [1]audioBuffer
}

// mono copies 32-bit float sound out of Core Audio's memory, which is valid only during its call, as one channel.
func mono(list *audioBufferList) []float32 {
	if list == nil || list.Count == 0 {
		return nil
	}
	buffer := list.Buffers[0]
	if buffer.Data == nil || buffer.Channels == 0 {
		return nil
	}
	channels := int(buffer.Channels)
	samples := unsafe.Slice((*float32)(buffer.Data), int(buffer.Bytes)/4)
	out := make([]float32, len(samples)/channels)
	for i := range out {
		var sum float32
		for _, sample := range samples[i*channels : (i+1)*channels] {
			sum += sample
		}
		out[i] = sum / float32(channels)
	}
	return out
}

type propertyAddress struct{ Selector, Scope, Element uint32 }

var (
	getPropertyData        func(object uint32, address *propertyAddress, qualifierSize uint32, qualifier unsafe.Pointer, size *uint32, data unsafe.Pointer) int32
	setPropertyData        func(object uint32, address *propertyAddress, qualifierSize uint32, qualifier unsafe.Pointer, size uint32, data unsafe.Pointer) int32
	createIOProcID         func(device uint32, callback uintptr, client uintptr, id *uintptr) int32
	destroyIOProcID        func(device uint32, id uintptr) int32
	deviceStart            func(device uint32, id uintptr) int32
	deviceStop             func(device uint32, id uintptr) int32
	createProcessTap       func(description objc.ID, tap *uint32) int32
	destroyProcessTap      func(tap uint32) int32
	createAggregateDevice  func(description objc.ID, device *uint32) int32
	destroyAggregateDevice func(device uint32) int32
)

func loadCoreAudio() error {
	library, err := purego.Dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", purego.RTLD_NOW|purego.RTLD_GLOBAL)
	if err != nil {
		return err
	}
	for name, function := range map[string]any{
		"AudioObjectGetPropertyData": &getPropertyData, "AudioObjectSetPropertyData": &setPropertyData,
		"AudioDeviceCreateIOProcID": &createIOProcID, "AudioDeviceDestroyIOProcID": &destroyIOProcID,
		"AudioDeviceStart": &deviceStart, "AudioDeviceStop": &deviceStop,
		"AudioHardwareCreateProcessTap": &createProcessTap, "AudioHardwareDestroyProcessTap": &destroyProcessTap,
		"AudioHardwareCreateAggregateDevice": &createAggregateDevice, "AudioHardwareDestroyAggregateDevice": &destroyAggregateDevice,
	} {
		symbol, err := purego.Dlsym(library, name)
		if err != nil {
			return fmt.Errorf("this macOS has no %s; macOS 14.2 or newer is needed", name)
		}
		purego.RegisterFunc(function, symbol)
	}
	return nil
}

func failure(call string, status int32) error {
	if status == 0 {
		return nil
	}
	code := []byte{byte(status >> 24), byte(status >> 16), byte(status >> 8), byte(status)}
	for _, c := range code {
		if c < ' ' || c > '~' {
			return fmt.Errorf("%s answered %d", call, status)
		}
	}
	return fmt.Errorf("%s answered '%s'", call, code)
}

func readProperty[T any](object, selector, scope uint32, call string) (T, error) {
	var value T
	size := uint32(unsafe.Sizeof(value))
	status := getPropertyData(object, &propertyAddress{selector, scope, 0}, 0, nil, &size, unsafe.Pointer(&value))
	return value, failure(call, status)
}

// Sound opens the microphone and the sound of the Mac.
type Sound struct{}

// source is an open device; its sound goes to its reader until Close.
type source struct {
	device     uint32
	sampleRate int
	// format is where macOS tells how the device works now.
	format  func() (streamFormat, error)
	closers []func() int32
}

// readers get the sound of the open devices, by the number that Core Audio gives back with each piece. One callback serves
// all devices, because purego never frees a callback.
var (
	readers    sync.Map
	lastReader atomic.Uintptr
	callback   = sync.OnceValue(func() uintptr {
		return purego.NewCallback(func(_ uintptr, _ uintptr, input *audioBufferList, _, _, _, reader uintptr) uintptr {
			if read, open := readers.Load(reader); open {
				read.(func([]float32))(mono(input))
			}
			return 0
		})
	})
)

func (s *source) Close() error {
	var failed error
	for i := len(s.closers) - 1; i >= 0; i-- {
		failed = errors.Join(failed, failure("closing the sound", s.closers[i]()))
	}
	s.closers = nil
	return failed
}

func (s *source) readFormat() error {
	format, err := s.format()
	if err != nil {
		return err
	}
	if format.Format != linearPCM || format.Flags&floatSamples == 0 || format.Bits != 32 || format.SampleRate <= 0 {
		return fmt.Errorf("a sound format this program does not read: %+v", format)
	}
	s.sampleRate = int(format.SampleRate)
	return nil
}

func (s *source) start(out func(samples []float32, sampleRate int)) error {
	reader := lastReader.Add(1)
	readers.Store(reader, func(samples []float32) { out(samples, s.sampleRate) })
	s.closers = append(s.closers, func() int32 { readers.Delete(reader); return 0 })
	var id uintptr
	if err := failure("AudioDeviceCreateIOProcID", createIOProcID(s.device, callback(), reader, &id)); err != nil {
		return err
	}
	s.closers = append(s.closers, func() int32 { return destroyIOProcID(s.device, id) })
	if err := failure("AudioDeviceStart", deviceStart(s.device, id)); err != nil {
		return err
	}
	s.closers = append(s.closers, func() int32 { return deviceStop(s.device, id) })
	log.Printf("sound device %d works at %d Hz", s.device, s.sampleRate)
	return nil
}

func (s *source) Changed() bool {
	format, err := s.format()
	return err != nil || int(format.SampleRate) != s.sampleRate
}

type microphone struct{ source }

func defaultMicrophone() (uint32, error) {
	return readProperty[uint32](systemObject, defaultInputDevice, scopeGlobal, "the default microphone")
}

func (m *microphone) Changed() bool {
	device, err := defaultMicrophone()
	return err != nil || device != m.device || m.source.Changed()
}

func (Sound) OpenMicrophone(ctx context.Context, out func(samples []float32, sampleRate int)) (listen.IStream, error) {
	if !microphoneAllowed() {
		return nil, errors.New("allow Calls in System Settings, Privacy & Security, Microphone")
	}
	// The user may answer macOS long after Stop.
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	device, err := defaultMicrophone()
	if err != nil {
		return nil, err
	}
	if device == 0 {
		return nil, errors.New("this Mac has no microphone")
	}
	m := &microphone{source{device: device, format: func() (streamFormat, error) {
		return readProperty[streamFormat](device, deviceStreamFormat, scopeInput, "the format of the microphone")
	}}}
	if err := m.readFormat(); err != nil {
		return nil, err
	}
	return m, m.start(out)
}

// OpenCallSound listens to what all programs play; they stay audible.
func (Sound) OpenCallSound(ctx context.Context, out func(samples []float32, sampleRate int)) (listen.IStream, error) {
	defer InPool()()
	s := &source{}
	if err := s.openTap(); err != nil {
		return s, err
	}
	if ctx.Err() != nil {
		return s, context.Cause(ctx)
	}
	return s, s.start(out)
}

func (s *source) openTap() error {
	class := objc.GetClass("CATapDescription")
	if class == 0 {
		return errors.New("this macOS cannot give the sound of the Mac; macOS 14.2 or newer is needed")
	}
	nothing := objc.ID(objc.GetClass("NSArray")).Send(objc.RegisterName("array"))
	description := objc.ID(class).Send(objc.RegisterName("alloc")).Send(objc.RegisterName("initMonoGlobalTapButExcludeProcesses:"), nothing)
	defer description.Send(objc.RegisterName("release"))
	description.Send(objc.RegisterName("setName:"), text("Calls"))
	description.Send(objc.RegisterName("setPrivate:"), true)
	var tap uint32
	if err := failure("AudioHardwareCreateProcessTap", createProcessTap(description, &tap)); err != nil {
		return err
	}
	s.closers = append(s.closers, func() int32 { return destroyProcessTap(tap) })
	uid, err := readProperty[objc.ID](tap, tapUID, scopeGlobal, "the name of the tap")
	if err != nil {
		return err
	}

	s.format = func() (streamFormat, error) {
		return readProperty[streamFormat](tap, tapFormat, scopeGlobal, "the format of the sound of the Mac")
	}
	if err := s.readFormat(); err != nil {
		return err
	}

	number := func(value bool) objc.ID {
		return objc.ID(objc.GetClass("NSNumber")).Send(objc.RegisterName("numberWithBool:"), value)
	}
	device := objc.ID(objc.GetClass("NSMutableDictionary")).Send(objc.RegisterName("dictionary"))
	for key, value := range map[string]objc.ID{
		"name":       text("Calls"),
		"uid":        objc.ID(objc.GetClass("NSUUID")).Send(objc.RegisterName("UUID")).Send(objc.RegisterName("UUIDString")),
		"subdevices": nothing,
		"private":    number(true),
		"stacked":    number(false),
	} {
		device.Send(objc.RegisterName("setObject:forKey:"), value, text(key))
	}
	if err := failure("AudioHardwareCreateAggregateDevice", createAggregateDevice(device, &s.device)); err != nil {
		return err
	}
	s.closers = append(s.closers, func() int32 { return destroyAggregateDevice(s.device) })
	taps := objc.ID(objc.GetClass("NSArray")).Send(objc.RegisterName("arrayWithObject:"), uid)
	status := setPropertyData(s.device, &propertyAddress{aggregateTapList, scopeGlobal, 0}, 0, nil, uint32(unsafe.Sizeof(taps)), unsafe.Pointer(&taps))
	if err := failure("adding the tap", status); err != nil {
		return err
	}
	return nil
}
