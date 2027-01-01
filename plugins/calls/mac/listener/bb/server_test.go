package bb

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// What BB really sends: the settings with a voices model that is turned off or has half a core, and a no to a label.
func TestAnswersOfBB(t *testing.T) {
	voices := ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/line_label") {
			_, _ = io.WriteString(w, `{"ok":true,"result":{"ok":false}}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"result":{"maxCallMinutes":180,"listener":{"minLoudness":0.01,"pauseMs":700,"maxPhraseSeconds":15,"minPhraseSeconds":0.3,"stopSeconds":30,"beatSeconds":5,"answerSeconds":10,"lostSeconds":180,"speechThreads":4,"voiceThreads":`+voices+`}}}`)
	}))
	defer server.Close()
	s := NewServer(server.URL)
	for _, voices = range []string{"0", "2.5"} {
		if _, err := s.Settings(context.Background()); err != nil {
			t.Errorf("voiceThreads %s stops the recording: %v", voices, err)
		}
	}
	if taken, err := s.Label(context.Background(), "one", Label{ID: 1}); taken || err != nil {
		t.Errorf("a label that BB refused: taken %t, %v", taken, err)
	}
}
