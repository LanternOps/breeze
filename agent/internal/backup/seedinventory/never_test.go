package seedinventory

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// A saved list holds a file that is now always left out. Another volume makes
// the walk start again: the new list never had the file, so its count is right.
func TestNeverAfterReset(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "base", "")
	put(t, o.Roots[0], "never", "xx")
	put(t, o.Roots[0], "child/file", "")
	checkpointRoot(t, o)
	var c cursor
	if err := json.Unmarshal(cursorBody(t, o), &c); err != nil || c.SeedFilesInventoried != 2 {
		t.Fatal(err, c)
	}
	queue, err := os.ReadFile(filepath.Join(o.Dir, "directories"))
	if err != nil {
		t.Fatal(err)
	}
	queue[8] ^= 1 // the volume of the root
	put(t, o.Dir, "directories", string(queue))
	sum := sha256.Sum256(queue)
	c.QueueHash = sum[:]
	replaceCursor(t, o, c)
	o.Never = func(live string) bool { return live == filepath.Join(o.Roots[0], "never") }
	var last Progress
	o.Progress = func(p Progress) { last = p }
	collect(t, o, "path_0/base", "path_0/child/file")
	if !last.SeedInventoryComplete || last.SeedFilesInventoried != 2 || last.SeedBytesInventoried != 0 {
		t.Fatalf("progress %+v, want 2 empty files", last)
	}
}
