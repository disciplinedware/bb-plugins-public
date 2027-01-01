package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/listen"
	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/macos"
)

// macOS shows windows only from the first thread.
func init() { runtime.LockOSThread() }

func runPlatform() {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	keepLog(filepath.Join(home, "Library", "Logs", "Calls.log"))
	p := readProgram()
	log.Printf("Calls %s starts", p.Version)
	if err := macos.Load(); err != nil {
		log.Fatal(err)
	}
	leave := macos.InPool()
	program, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	// Elsewhere macOS runs a downloaded program from a hidden copy, and permissions and the login start do not hold.
	if !strings.HasPrefix(program, "/Applications/") && !strings.HasPrefix(program, filepath.Join(home, "Applications")+"/") {
		macos.AskNow("Move Calls to Applications", "Drag Calls into the Applications folder, then open it there.", "OK")
		return
	}
	listener, err := serve(p, platform{
		sound: macos.Sound{}, folder: filepath.Join(home, "Library", "Application Support", "Calls"),
		library: filepath.Join(filepath.Dir(filepath.Dir(program)), "Frameworks", "libonnxruntime.dylib"),
		asks: func(origin string) bool {
			const allow = 1
			return macos.Ask("Let this page record your calls?", origin+"\n\nIt can then start a recording when you press Start call. It gets the text of the call, never the sound, and can choose the speech model. Allow it only if this is your BB.", "Do Not Allow", "Allow") == allow
		},
	})
	if err != nil {
		log.Print(err)
		macos.AskNow("Calls does not start", "Another Calls may run already: look for its mark at the top of the screen.\n\n"+err.Error(), "OK")
		return
	}
	menu := macos.NewMenu()
	show := func() { menu.Show(menuOf(listener)) }
	show()
	go func() {
		changed, _ := listener.Board.Watch()
		for shown := menuFacts(listener.Board.State()); ; <-changed {
			if now := menuFacts(listener.Board.State()); now != shown {
				shown = now
				macos.OnFirstThread(show)
			}
		}
	}()
	refresh = func() { macos.OnFirstThread(show) }
	if macos.MicrophoneUnasked() {
		go firstOpening()
	}
	leave()
	macos.Run()
}

// refresh draws the menu again after a change that is not in the state.
var refresh func()

// soundIsOpen while macOS asks for the permission, at most for mostAsking.
var soundIsOpen atomic.Bool

const mostAsking = 2 * time.Minute

func firstOpening() {
	macos.Ask("Calls is almost ready", "macOS now asks for the microphone and for the sound of this Mac. Allow both: this is how Calls hears you and the others.\n\nmacOS asks only while a program opens the sound, so Calls opens it now and keeps nothing of it. Later it records only between Start and Stop on the page Calls in BB.", "Continue")
	soundIsOpen.Store(true)
	refresh()
	asked, err := macos.AskPermissions()
	if err != nil {
		log.Printf("asking for the sound: %v", err)
	}
	// The sound stays open while macOS asks: closed at once, the question may go with it.
	end := func() {
		asked()
		soundIsOpen.Store(false)
		refresh()
	}
	time.AfterFunc(mostAsking, end)
	macos.Ask("Did macOS ask for both?", "Allow the microphone and the sound of this Mac in the windows of macOS. Then press Done.\n\nNo window came? Press Done too: macOS asks at the first Start call.", "Done")
	end()
	const yes = 0
	if macos.Ask("Open Calls when you log in?", "Then it is always ready for a call. While no call is listened to, it uses no processor time and very little memory.", "Open at Login", "Not Now") == yes {
		openAtLogin(true)
	}
}

func openAtLogin(on bool) {
	if err := macos.SetOpensAtLogin(on); err != nil {
		log.Printf("open at login %t: %v", on, err)
		macos.Ask("macOS did not change this", "Change it by hand: System Settings, General, Login Items.\n\n"+err.Error(), "OK")
	}
	refresh()
}

// menuFacts are the parts of the state that the menu shows.
func menuFacts(s listen.State) string {
	return fmt.Sprint(s.Phase, s.StartedAt, s.Unsaved, s.Model.State, percent(s.Model))
}

func percent(m listen.Model) int64 {
	if m.TotalBytes == 0 {
		return 0
	}
	return m.LoadedBytes * 100 / m.TotalBytes
}

// menuOf gives one mark for every state. The menu and the page Calls say when it records, and macOS shows its own mark then.
func menuOf(l *listen.Listener) (symbol, label string, items []macos.Item) {
	s := l.Board.State()
	symbol, label = "phone", "Calls does not record"
	switch {
	case soundIsOpen.Load():
		label = "Calls asks for the sound"
		items = append(items, macos.Item{Title: "macOS asks for the sound. Nothing is kept"})
	case s.Phase == listen.Starting:
		label = "Calls starts to record"
		items = append(items, macos.Item{Title: "Starting"})
	case s.Phase == listen.Listening:
		label = "Calls records"
		items = append(items, macos.Item{Title: "Recording since " + time.UnixMilli(int64(s.StartedAt*1000)).Format("15:04")})
	case s.Phase == listen.Stopping:
		items = append(items, macos.Item{Title: "Not recording. The last words become text"})
	case s.Model.State == listen.ModelLoading:
		items = append(items, macos.Item{Title: fmt.Sprintf("Downloading the speech model: %d%%", percent(s.Model))})
	case s.Model.State == listen.ModelFailed:
		items = append(items, macos.Item{Title: "The speech model does not download. Trying again"})
	default:
		items = append(items, macos.Item{Title: "Not recording"})
	}
	if s.Unsaved > 0 {
		items = append(items, macos.Item{Title: fmt.Sprintf("Not saved in BB yet: %d phrases", s.Unsaved)})
	}
	if s.Phase == listen.Starting || s.Phase == listen.Listening {
		items = append(items, macos.Item{Title: "Stop", Choose: func() { l.Stop(listen.StoppedByUser) }})
	}
	atLogin := macos.OpensAtLogin()
	return symbol, label, append(items,
		macos.Item{Title: "Open at Login", Checked: atLogin, Choose: func() { openAtLogin(!atLogin) }},
		macos.Item{Title: "Version " + s.Version},
		macos.Item{Title: "Quit Calls", Choose: func() { quit(l) }},
	)
}

// quit saves what was said before the program ends.
func quit(l *listen.Listener) {
	changed, unwatch := l.Board.Watch()
	defer unwatch()
	l.Stop(listen.StoppedByUser)
	for l.Board.State().Phase != listen.Idle {
		<-changed
	}
	// BB hears of the end before the program is gone.
	l.Sent(5 * time.Second)
	const quitNow = 1
	if n := l.Board.State().Unsaved; n > 0 && macos.Ask("Quit and lose text?", fmt.Sprintf("BB does not answer, and %d phrases are not saved there yet.", n), "Wait", "Quit") != quitNow {
		return
	}
	log.Print("Calls ends")
	os.Exit(0)
}

// keepLog writes to a file that begins anew when it is over 1 MB. It never gets a word of a call.
func keepLog(path string) {
	mode := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if info, err := os.Stat(path); err == nil && info.Size() > 1<<20 {
		mode |= os.O_TRUNC
	}
	file, err := os.OpenFile(path, mode, 0o600)
	if err != nil {
		return
	}
	log.SetOutput(file)
	if err := debug.SetCrashOutput(file, debug.CrashOptions{}); err != nil {
		log.Print(err)
	}
}
