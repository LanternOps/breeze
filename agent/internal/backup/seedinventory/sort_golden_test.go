package seedinventory

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestInventorySegmentsGolden(t *testing.T) {
	o := fixture(t)
	o.LiveRoots = []string{"/data"}
	f, err := os.Create(filepath.Join(o.Dir, "segments"))
	if err != nil {
		t.Fatal(err)
	}
	s := store{Options: o, ctx: t.Context(), data: stream{f, sha256.New(), func(int) error { return nil }}}
	for i := range 300 {
		dir := "other"
		if i%3 == 0 {
			dir = "Users/me"
		}
		if err := s.add(Record{Path: fmt.Sprintf("path_0/%s/%03d", dir, 299-i), Size: int64(i % 7), Mtime: int64(i), Volume: 3, FileID: [16]byte{byte(i)}}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%x", sha256.Sum256(b)); got != "7f4e7729f77433225507e415f9be80b64b7ee8c4a233900901fe8159e30860d2" {
		t.Fatalf("segments %s", got)
	}
}
