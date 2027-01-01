//go:build darwin

package macos

import (
	"context"
	"errors"
	"runtime"
	"sync"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

func text(s string) objc.ID {
	return objc.ID(objc.GetClass("NSString")).Send(objc.RegisterName("stringWithUTF8String:"), s)
}

func class(name string) objc.ID { return objc.ID(objc.GetClass(name)) }

// InPool frees what Cocoa makes on this thread when the returned function runs.
func InPool() (leave func()) {
	runtime.LockOSThread()
	pool := class("NSAutoreleasePool").Send(objc.RegisterName("alloc")).Send(objc.RegisterName("init"))
	return func() {
		pool.Send(objc.RegisterName("drain"))
		runtime.UnlockOSThread()
	}
}

// Load makes the frameworks of macOS ready. Call it first, from the first thread of the program.
func Load() error {
	for _, name := range []string{"AppKit", "AVFoundation", "ServiceManagement"} {
		if _, err := purego.Dlopen("/System/Library/Frameworks/"+name+".framework/"+name, purego.RTLD_NOW|purego.RTLD_GLOBAL); err != nil {
			return err
		}
	}
	if err := loadCoreAudio(); err != nil {
		return err
	}
	const inMenuBarOnly = 1 // NSApplicationActivationPolicyAccessory
	class("NSApplication").Send(objc.RegisterName("sharedApplication")).Send(objc.RegisterName("setActivationPolicy:"), inMenuBarOnly)
	return makeHands()
}

// Run shows the menu and serves the windows until the program ends. Only from the first thread.
func Run() {
	class("NSApplication").Send(objc.RegisterName("sharedApplication")).Send(objc.RegisterName("run"))
}

const (
	firstButton = 1000 // NSAlertFirstButtonReturn
	permitted   = 3    // AVAuthorizationStatusAuthorized
	unasked     = 0    // AVAuthorizationStatusNotDetermined
	soundMedia  = "soun"
)

// Ask shows a question over all windows and gives the number of the pressed button, from 0. Not from the first thread.
func Ask(title, details string, buttons ...string) (pressed int) {
	OnFirstThread(func() { pressed = AskNow(title, details, buttons...) })
	return pressed
}

// AskNow is Ask from the first thread.
func AskNow(title, details string, buttons ...string) int {
	class("NSApplication").Send(objc.RegisterName("sharedApplication")).Send(objc.RegisterName("activateIgnoringOtherApps:"), true)
	alert := class("NSAlert").Send(objc.RegisterName("alloc")).Send(objc.RegisterName("init"))
	defer alert.Send(objc.RegisterName("release"))
	alert.Send(objc.RegisterName("setMessageText:"), text(title))
	alert.Send(objc.RegisterName("setInformativeText:"), text(details))
	for _, button := range buttons {
		alert.Send(objc.RegisterName("addButtonWithTitle:"), text(button))
	}
	return objc.Send[int](alert, objc.RegisterName("runModal")) - firstButton
}

func microphoneStatus() int {
	defer InPool()()
	return objc.Send[int](class("AVCaptureDevice"), objc.RegisterName("authorizationStatusForMediaType:"), text(soundMedia))
}

// MicrophoneUnasked: macOS has not asked the user about the microphone yet.
func MicrophoneUnasked() bool { return microphoneStatus() == unasked }

// microphoneAllowed lets macOS ask once; later it returns the earlier answer.
func microphoneAllowed() bool {
	if status := microphoneStatus(); status != unasked {
		return status == permitted
	}
	defer InPool()()
	answer := make(chan bool, 1)
	block := objc.NewBlock(func(_ objc.Block, granted bool) { answer <- granted })
	defer block.Release()
	class("AVCaptureDevice").Send(objc.RegisterName("requestAccessForMediaType:completionHandler:"), text(soundMedia), block)
	return <-answer
}

// AskPermissions lets macOS ask for the microphone and for the sound of the Mac now, not in the first seconds of a call.
// The sound is open until done; nothing of it is kept.
func AskPermissions() (done func(), err error) {
	microphoneAllowed()
	stream, err := Sound{}.OpenCallSound(context.Background(), func([]float32, int) {})
	return sync.OnceFunc(func() { _ = stream.Close() }), err
}

func (Sound) KeepAwake() (release func()) {
	defer InPool()()
	const userInitiated, latencyCritical = 0x00FFFFFF, 0xFF00000000
	info := class("NSProcessInfo").Send(objc.RegisterName("processInfo"))
	activity := info.Send(objc.RegisterName("beginActivityWithOptions:reason:"), uint64(userInitiated|latencyCritical), text("Listening to a call")).Send(objc.RegisterName("retain"))
	return func() {
		defer InPool()()
		info.Send(objc.RegisterName("endActivity:"), activity)
		activity.Send(objc.RegisterName("release"))
	}
}

// OpensAtLogin says whether macOS starts the program when the user logs in.
func OpensAtLogin() bool {
	defer InPool()()
	const enabled = 1 // SMAppServiceStatusEnabled
	return objc.Send[int](class("SMAppService").Send(objc.RegisterName("mainAppService")), objc.RegisterName("status")) == enabled
}

func SetOpensAtLogin(on bool) error {
	defer InPool()()
	change := "unregisterAndReturnError:"
	if on {
		change = "registerAndReturnError:"
	}
	var failed objc.ID
	if objc.Send[bool](class("SMAppService").Send(objc.RegisterName("mainAppService")), objc.RegisterName(change), &failed) {
		return nil
	}
	if failed == 0 {
		return errors.New("macOS refused")
	}
	return errors.New(objc.Send[string](failed.Send(objc.RegisterName("localizedDescription")), objc.RegisterName("UTF8String")))
}
