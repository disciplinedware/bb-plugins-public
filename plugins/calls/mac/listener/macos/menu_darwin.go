//go:build darwin

package macos

import (
	"log"

	"github.com/ebitengine/purego/objc"
)

// hands is the object that macOS calls: for a chosen line of the menu and for work on the first thread.
var (
	hands   objc.ID
	work    = make(chan func(), 16)
	choices []func()
	runNext = objc.RegisterName("runNext:")
	choose  = objc.RegisterName("choose:")
)

func makeHands() error {
	made, err := objc.RegisterClass("CallsHands", objc.GetClass("NSObject"), nil, nil, []objc.MethodDef{
		{Cmd: runNext, Fn: func(objc.ID, objc.SEL, objc.ID) { (<-work)() }},
		{Cmd: choose, Fn: func(_ objc.ID, _ objc.SEL, item objc.ID) {
			if n := objc.Send[int](item, objc.RegisterName("tag")); n >= 0 && n < len(choices) {
				// Not here: a choice may ask or wait, and this thread draws the menu.
				go choices[n]()
			}
		}},
	})
	if err != nil {
		return err
	}
	hands = objc.ID(made).Send(objc.RegisterName("alloc")).Send(objc.RegisterName("init"))
	return nil
}

// OnFirstThread runs do where macOS wants its windows, and waits for it. Not from the first thread itself.
func OnFirstThread(do func()) {
	done := make(chan struct{})
	work <- func() {
		defer close(done)
		do()
	}
	leave := InPool()
	hands.Send(objc.RegisterName("performSelectorOnMainThread:withObject:waitUntilDone:"), runNext, objc.ID(0), false)
	leave()
	// Two calls at once may run each other's work, so each waits for its own.
	<-done
}

// Item is one line of the menu. Choose nil: it only tells something.
type Item struct {
	Title   string
	Checked bool
	Choose  func()
}

// Menu is the mark of the program in the menu bar.
type Menu struct{ mark objc.ID }

// NewMenu: from the first thread, before Run.
func NewMenu() *Menu {
	const asLongAsItsText = -1.0 // NSVariableStatusItemLength
	mark := class("NSStatusBar").Send(objc.RegisterName("systemStatusBar")).Send(objc.RegisterName("statusItemWithLength:"), asLongAsItsText)
	return &Menu{mark.Send(objc.RegisterName("retain"))}
}

// Show changes the mark and its menu; symbol is a name of SF Symbols, drawn in the colour of the menu bar. From the first thread.
func (m *Menu) Show(symbol, label string, items []Item) {
	button := m.mark.Send(objc.RegisterName("button"))
	image := class("NSImage").Send(objc.RegisterName("imageWithSystemSymbolName:accessibilityDescription:"), text(symbol), text(label))
	if image == 0 {
		log.Printf("this macOS has no symbol %s", symbol)
		button.Send(objc.RegisterName("setTitle:"), text("Calls"))
	} else {
		button.Send(objc.RegisterName("setTitle:"), text(""))
	}
	button.Send(objc.RegisterName("setImage:"), image)
	menu := class("NSMenu").Send(objc.RegisterName("alloc")).Send(objc.RegisterName("init"))
	menu.Send(objc.RegisterName("setAutoenablesItems:"), false)
	choices = nil
	for _, item := range items {
		line := class("NSMenuItem").Send(objc.RegisterName("alloc")).Send(objc.RegisterName("initWithTitle:action:keyEquivalent:"), text(item.Title), choose, text(""))
		line.Send(objc.RegisterName("setTarget:"), hands)
		line.Send(objc.RegisterName("setTag:"), len(choices))
		line.Send(objc.RegisterName("setEnabled:"), item.Choose != nil)
		if item.Checked {
			line.Send(objc.RegisterName("setState:"), 1)
		}
		choices = append(choices, item.Choose)
		menu.Send(objc.RegisterName("addItem:"), line)
		line.Send(objc.RegisterName("release"))
	}
	m.mark.Send(objc.RegisterName("setMenu:"), menu)
	menu.Send(objc.RegisterName("release"))
}
