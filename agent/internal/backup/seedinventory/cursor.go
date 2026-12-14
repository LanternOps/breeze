package seedinventory

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
)

func (s *store) restore() error {
	b, err := os.ReadFile(filepath.Join(s.Dir, "cursor"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(b) > sha256.Size {
		body := b[sha256.Size:]
		sum := sha256.Sum256(body)
		if bytes.Equal(sum[:], b[:sha256.Size]) && json.Unmarshal(body, &s.cursor) == nil && s.Layout == s.LayoutFingerprint && s.Filter == s.FilterFingerprint {
			valid, err := s.verify(&s.queue, s.QueueEnd, s.QueueHash)
			if err != nil {
				return err
			}
			if valid {
				valid, err = s.verify(&s.data, s.DataEnd, s.DataHash)
				if err != nil {
					return err
				}
				if valid {
					return nil
				}
			}
		}
	}
	return s.reset()
}

func (s *store) reset() error {
	s.batch = nil
	s.pathBytes = 0
	s.cursor = cursor{Layout: s.LayoutFingerprint, Filter: s.FilterFingerprint, Progress: Progress{SeedPhase: "inventorying"}}
	for _, f := range []*stream{&s.data, &s.queue} {
		f.hash.Reset()
		if err := f.Truncate(0); err != nil {
			return err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
	}
	for i, root := range s.Roots {
		if root == "" {
			return errors.New("empty inventory root")
		}
		if err := s.enqueue(i, ""); err != nil {
			return err
		}
	}
	return nil
}

func (s *store) verify(f *stream, end int64, sum []byte) (bool, error) {
	for left := end; left > 0; {
		if err := s.ctx.Err(); err != nil {
			return false, err
		}
		n, err := io.CopyN(f.hash, f.File, min(left, 4<<20))
		if errors.Is(err, io.EOF) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		left -= n
	}
	if !bytes.Equal(f.hash.Sum(nil), sum) {
		return false, nil
	}
	return true, f.Truncate(end)
}
