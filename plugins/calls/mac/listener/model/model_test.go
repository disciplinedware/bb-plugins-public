package model

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFetchGoesOnAfterACutAndRefusesOtherBytes(t *testing.T) {
	data := bytes.Repeat([]byte("speech"), 500_000)
	sum := sha256.Sum256(data)
	var ranges []string
	cut, wrong := true, false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ranges = append(ranges, r.Header.Get("Range"))
		switch {
		case wrong:
			_, _ = w.Write(make([]byte, len(data)))
		case cut:
			w.Header().Set("Content-Length", "3000000")
			_, _ = w.Write(data[:1_000_000])
		default:
			http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
		}
	}))
	defer server.Close()
	m := Model{Address: server.URL + "/", Files: []File{{"weights", int64(len(data)), hex.EncodeToString(sum[:])}}}
	folder := t.TempDir()
	fetch := func() error { return m.Fetch(t.Context(), folder, func(int64, int64) {}) }
	if err := fetch(); err == nil {
		t.Fatal("a cut download passed")
	}
	cut = false
	if err := fetch(); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(folder, "weights")); !bytes.Equal(got, data) {
		t.Fatal("other bytes")
	}
	if len(ranges) != 2 || ranges[1] != "bytes=1000000-" {
		t.Fatalf("asked for %v", ranges)
	}
	if err := fetch(); err != nil || len(ranges) != 2 {
		t.Fatal("a file that is there was asked for again")
	}
	folder, wrong = t.TempDir(), true
	if err := fetch(); err == nil {
		t.Fatal("a file with another sum passed")
	}
	if _, err := os.Stat(filepath.Join(folder, "weights")); err == nil {
		t.Fatal("a file with another sum is used")
	}
	wrong = false
	if err := fetch(); err != nil {
		t.Fatal(err)
	}
}

func TestTidyKeepsOnlyTheRevisionInUse(t *testing.T) {
	root, old, inUse := t.TempDir(), strings.Repeat("0a", 20), strings.Repeat("1b", 20)
	for _, path := range []string{"model/" + old, "model/" + inUse, "model/notes", "voices/" + old} {
		if err := os.MkdirAll(filepath.Join(root, path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, path, "model.onnx"), []byte("speech"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := Tidy(filepath.Join(root, "model", inUse)); err != nil {
		t.Fatal(err)
	}
	for path, kept := range map[string]bool{"model/" + old: false, "model/" + inUse + "/model.onnx": true, "model/notes/model.onnx": true, "voices/" + old + "/model.onnx": true} {
		if _, err := os.Stat(filepath.Join(root, path)); (err == nil) != kept {
			t.Errorf("%s: kept %t", path, err == nil)
		}
	}
}
