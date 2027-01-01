// Package model keeps the files of the speech model on this computer.
package model

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

type File struct {
	Name   string `json:"name"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// Model names exact files: each is checked by its sum before it is used.
type Model struct {
	Address  string `json:"address"`
	Revision string `json:"revision"`
	Files    []File `json:"files"`
}

var isRevision = regexp.MustCompile(`^[0-9a-f]{40}$`).MatchString

// Tidy deletes the other revisions beside folder, and nothing else: an older version of this program left them, and each is
// hundreds of megabytes.
func Tidy(folder string) error {
	all, err := os.ReadDir(filepath.Dir(folder))
	if err != nil {
		return err
	}
	for _, other := range all {
		if other.IsDir() && isRevision(other.Name()) && other.Name() != filepath.Base(folder) {
			err = errors.Join(err, os.RemoveAll(filepath.Join(filepath.Dir(folder), other.Name())))
		}
	}
	return err
}

// quiet is the longest time a download may give no byte.
const quiet = 30 * time.Second

// Fetch downloads what is missing in folder; an interrupted download goes on where it stopped.
func (m Model) Fetch(ctx context.Context, folder string, progress func(loaded, total int64)) error {
	if err := os.MkdirAll(folder, 0o755); err != nil {
		return err
	}
	var before, total int64
	for _, file := range m.Files {
		total += file.Bytes
	}
	for _, file := range m.Files {
		path := filepath.Join(folder, file.Name)
		// The name without .part is given only after the check.
		if info, err := os.Stat(path); err != nil || info.Size() != file.Bytes {
			if err := fetch(ctx, m.Address+file.Name, path+".part", file, func(loaded int64) { progress(before+loaded, total) }); err != nil {
				return fmt.Errorf("%s: %w", file.Name, err)
			}
			if err := os.Rename(path+".part", path); err != nil {
				return err
			}
		}
		before += file.Bytes
		progress(before, total)
	}
	return nil
}

func fetch(ctx context.Context, address, path string, file File, progress func(loaded int64)) error {
	part, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer part.Close()
	sum := sha256.New()
	have, err := io.Copy(sum, part)
	if err != nil {
		return err
	}
	if have < file.Bytes {
		ctx, cancel := context.WithCancelCause(ctx)
		defer cancel(nil)
		watch := time.AfterFunc(quiet, func() { cancel(fmt.Errorf("no data for %s", quiet)) })
		defer watch.Stop()
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return err
		}
		request.Header.Set("Range", fmt.Sprintf("bytes=%d-", have))
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return errors.Join(context.Cause(ctx), err)
		}
		defer response.Body.Close()
		if response.StatusCode == http.StatusOK && have > 0 {
			// The server sends the whole file again.
			have = 0
			sum.Reset()
			if err := part.Truncate(0); err != nil {
				return err
			}
			if _, err := part.Seek(0, io.SeekStart); err != nil {
				return err
			}
		} else if response.StatusCode != http.StatusPartialContent && response.StatusCode != http.StatusOK {
			return fmt.Errorf("the download server answered %s", response.Status)
		}
		body := io.LimitReader(response.Body, file.Bytes-have+1)
		buffer := make([]byte, 1<<20)
		for {
			n, err := body.Read(buffer)
			if n > 0 {
				watch.Reset(quiet)
				if _, err := part.Write(buffer[:n]); err != nil {
					return err
				}
				sum.Write(buffer[:n])
				have += int64(n)
				progress(have)
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return errors.Join(context.Cause(ctx), err)
			}
		}
		if have < file.Bytes {
			return errors.New("the download was cut off")
		}
	}
	if hex.EncodeToString(sum.Sum(nil)) != file.SHA256 {
		return errors.Join(errors.New("the downloaded file is damaged and is downloaded again"), part.Truncate(0))
	}
	return part.Sync()
}
