// Package bb is the plugin Calls on the BB server, as this program sees it. The methods are those of contract.ts.
package bb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// Refused is an answer of the server that says no; any other error means that no answer came.
type Refused struct{ Message string }

func (r Refused) Error() string { return r.Message }

// Settings are the part of settings_get that listening needs.
type Settings struct {
	MaxCallMinutes float64 `json:"maxCallMinutes"`
	Listener       struct {
		MinLoudness      float64 `json:"minLoudness"`
		PauseMs          float64 `json:"pauseMs"`
		MaxPhraseSeconds float64 `json:"maxPhraseSeconds"`
		MinPhraseSeconds float64 `json:"minPhraseSeconds"`
		StopSeconds      float64 `json:"stopSeconds"`
		BeatSeconds      float64 `json:"beatSeconds"`
		AnswerSeconds    float64 `json:"answerSeconds"`
		LostSeconds      float64 `json:"lostSeconds"`
		SpeechThreads    float64 `json:"speechThreads"`
		// VoiceThreads below 1: people are not told apart.
		VoiceThreads float64 `json:"voiceThreads"`
	} `json:"listener"`
}

// Line is one recognized phrase. ID counts the lines of one time of listening, so a line sent twice is kept once.
type Line struct {
	ID      int     `json:"id"`
	Speaker string  `json:"speaker"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
	Text    string  `json:"text"`
	SttMs   int64   `json:"sttMs"`
}

// Label says who said a line that BB has already: its parts follow each other.
type Label struct {
	ID    int    `json:"id"`
	Parts []Part `json:"parts"`
}

type Part struct {
	// Person counts from 1 in the call.
	Person int     `json:"person"`
	Start  float64 `json:"start"`
	Words  int     `json:"words"`
}

type Beat struct {
	CallSound bool   `json:"callSound"`
	Model     string `json:"model"`
	Waiting   int    `json:"waiting"`
}

type Server struct {
	// Origin is the address of BB that the user allowed.
	Origin string
	Client *http.Client
}

func (s Server) Address() string { return s.Origin }

func (s Server) call(ctx context.Context, method string, input, output any) error {
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.Origin+"/api/v1/plugins/calls/rpc/"+method, bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := s.Client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("no answer from BB: %w", context.Cause(ctx))
		}
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 4<<20))
	if err != nil {
		return err
	}
	var answer struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
		Error  struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &answer); (err != nil || !answer.OK && answer.Error.Message == "") && (response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden) {
		return errors.New("BB asks Calls for Mac to sign in, which it cannot do. Open BB at an address that needs no sign-in on this Mac")
	} else if err != nil {
		// A proxy answers for a BB that is away.
		return fmt.Errorf("BB is not there: %s", response.Status)
	}
	if !answer.OK {
		if answer.Error.Message == "" {
			return errors.New("BB is not there: " + response.Status)
		}
		return Refused{answer.Error.Message}
	}
	return json.Unmarshal(answer.Result, output)
}

func (s Server) Settings(ctx context.Context) (Settings, error) {
	var settings Settings
	err := s.call(ctx, "settings_get", nil, &settings)
	if l := settings.Listener; err == nil && (settings.MaxCallMinutes <= 0 || l.MinLoudness <= 0 || l.PauseMs <= 0 || l.MaxPhraseSeconds <= 0 || l.StopSeconds <= 0 || l.BeatSeconds <= 0 || l.AnswerSeconds <= 0 || l.LostSeconds <= 0 || l.SpeechThreads < 1) {
		return settings, errors.New("the settings of Calls in BB do not fit this version of the program")
	}
	return settings, err
}

// Started names the new time of listening. People is the highest number that a person of the call has already.
type Started struct {
	StretchID string `json:"stretchId"`
	People    int    `json:"people"`
}

func (s Server) Start(ctx context.Context, callID string) (started Started, err error) {
	err = s.call(ctx, "call_start", map[string]string{"callId": callID}, &started)
	return started, err
}

// Line says whether the line was kept: an echo of the other person is not.
func (s Server) Line(ctx context.Context, stretchID string, line Line) (kept bool, err error) {
	var answer struct {
		Kept bool `json:"kept"`
	}
	err = s.call(ctx, "line_add", struct {
		StretchID string `json:"stretchId"`
		Line
	}{stretchID, line}, &answer)
	return answer.Kept, err
}

// Label says whether BB took it: not for a line that it does not know or that has another label.
func (s Server) Label(ctx context.Context, stretchID string, label Label) (taken bool, err error) {
	var answer struct {
		OK bool `json:"ok"`
	}
	err = s.call(ctx, "line_label", struct {
		StretchID string `json:"stretchId"`
		Label
	}{stretchID, label}, &answer)
	return answer.OK, err
}

// Beat says that the program listens; goOn false: stop, for reason.
func (s Server) Beat(ctx context.Context, stretchID string, beat Beat) (goOn bool, reason string, err error) {
	var answer struct {
		Go     bool   `json:"go"`
		Reason string `json:"reason"`
	}
	err = s.call(ctx, "listen_beat", struct {
		StretchID string `json:"stretchId"`
		Beat
	}{stretchID, beat}, &answer)
	return answer.Go, answer.Reason, err
}

func (s Server) End(ctx context.Context, stretchID, reason string) error {
	return s.call(ctx, "listen_end", map[string]string{"stretchId": stretchID, "reason": reason}, new(struct{}))
}

func NewServer(origin string) Server {
	return Server{Origin: origin, Client: &http.Client{Transport: &http.Transport{
		Proxy: http.ProxyFromEnvironment, ForceAttemptHTTP2: true, IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 10 * time.Second,
	}}}
}
