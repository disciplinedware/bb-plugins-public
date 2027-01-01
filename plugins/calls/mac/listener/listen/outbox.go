package listen

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/disciplinedware/bb-plugins-public/plugins/calls/mac/listener/bb"
)

// outbox sends the lines of one time of listening in order, then who said them, then its end. It lives on after Stop until BB has taken all.
type outbox struct {
	server    IServer
	callID    string
	stretchID string
	settings  bb.Settings
	taken     func(line bb.Line, kept bool)
	// unsaved tells of lines that BB has not taken for a while; 0: all is well again.
	unsaved func(count int, why error)

	mutex sync.Mutex
	lines []bb.Line
	// labels wait until all lines are there, so they hold up no text.
	labels []bb.Label
	end    string
	wake   chan struct{}
	since  time.Time
	// labelsLate is since when BB gives no answer to a label.
	labelsLate time.Time
	// leaveLabel ends the request of a label that BB does not answer, because a line goes first. BB takes a label twice as once.
	leaveLabel context.CancelFunc
}

func (o *outbox) add(line bb.Line) {
	o.mutex.Lock()
	o.lines = append(o.lines, line)
	if o.leaveLabel != nil {
		o.leaveLabel()
	}
	o.mutex.Unlock()
	o.signal()
}

func (o *outbox) addLabel(label bb.Label) {
	o.mutex.Lock()
	o.labels = append(o.labels, label)
	o.mutex.Unlock()
	o.signal()
}

// close sends the end after the last line. No line comes after it.
func (o *outbox) close(reason string) {
	o.mutex.Lock()
	o.end = reason
	o.mutex.Unlock()
	o.signal()
}

func (o *outbox) signal() {
	select {
	case o.wake <- struct{}{}:
	default:
	}
}

func (o *outbox) left() int {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	return len(o.lines)
}

func (o *outbox) next() (line *bb.Line, label *bb.Label, end string) {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	if len(o.lines) > 0 {
		first := o.lines[0]
		return &first, nil, ""
	}
	if len(o.labels) > 0 {
		first := o.labels[0]
		return nil, &first, ""
	}
	return nil, nil, o.end
}

func (o *outbox) dropLabels(count int) {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	o.labels = o.labels[count:]
}

// sendLabel: a line without its person is still a good line, so BB's no is final.
func (o *outbox) sendLabel(label bb.Label) {
	ctx, cancel := context.WithTimeout(context.Background(), seconds(o.settings.Listener.AnswerSeconds))
	defer cancel()
	o.mutex.Lock()
	o.leaveLabel = cancel
	if len(o.lines) > 0 {
		cancel()
	}
	o.mutex.Unlock()
	taken, err := o.server.Label(ctx, o.stretchID, label)
	if refused := new(bb.Refused); err == nil || errors.As(err, refused) {
		if !taken {
			log.Printf("people: BB did not take who said line %d: %v", label.ID, err)
		}
		o.labelsLate = time.Time{}
		o.dropLabels(1)
		return
	}
	if o.labelsLate.IsZero() {
		o.labelsLate = time.Now()
	}
	if o.closed() && time.Since(o.labelsLate) > seconds(o.settings.Listener.LostSeconds) {
		log.Printf("people: BB did not take who said the last lines: %v", err)
		o.mutex.Lock()
		o.labels = nil
		o.mutex.Unlock()
		return
	}
	// A new line does not wait for the next try.
	select {
	case <-o.wake:
	case <-time.After(seconds(o.settings.Listener.BeatSeconds)):
	}
}

func (o *outbox) run() {
	shown := false
	for {
		line, label, end := o.next()
		if label != nil {
			o.sendLabel(*label)
			continue
		}
		if line == nil && end == "" {
			<-o.wake
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), seconds(o.settings.Listener.AnswerSeconds))
		var err error
		if line == nil {
			err = o.server.End(ctx, o.stretchID, end)
		} else {
			var kept bool
			if kept, err = o.server.Line(ctx, o.stretchID, *line); err == nil {
				o.mutex.Lock()
				o.lines = o.lines[1:]
				o.mutex.Unlock()
				o.taken(*line, kept)
			}
		}
		cancel()
		if err == nil {
			o.since = time.Time{}
			if shown && (line == nil || o.left() == 0) {
				shown = false
				o.unsaved(0, nil)
			}
			if line == nil {
				return
			}
			continue
		}
		if o.since.IsZero() {
			o.since = time.Now()
		}
		waited := time.Since(o.since)
		// BB is there and does not want it: after a while it never will.
		if refused := new(bb.Refused); errors.As(err, refused) && waited > seconds(o.settings.Listener.LostSeconds) && o.closed() {
			if line == nil {
				log.Printf("BB did not take the end of a call: %v", err)
				return
			}
			o.mutex.Lock()
			words := make([]string, 0, len(o.lines))
			for _, line := range o.lines {
				words = append(words, `"`+line.Text+`"`)
			}
			o.lines = nil
			o.mutex.Unlock()
			shown = false
			o.unsaved(0, fmt.Errorf("BB did not take the last phrases of the call %s: %w. Copy them if you need them: %s", o.callID, err, strings.Join(words, " ")))
			continue
		}
		if waited >= seconds(o.settings.Listener.AnswerSeconds) && o.left() > 0 {
			shown = true
			o.unsaved(o.left(), err)
		}
		time.Sleep(min(max(seconds(o.settings.Listener.BeatSeconds), waited/10), time.Minute))
	}
}

func (o *outbox) closed() bool {
	o.mutex.Lock()
	defer o.mutex.Unlock()
	return o.end != ""
}

func seconds(n float64) time.Duration { return time.Duration(n * float64(time.Second)) }
