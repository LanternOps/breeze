package seedinventory

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A saved list with one unreadable folder starts again, because a volume
// changed. Meanwhile the source of another root goes away, so again exactly one
// folder cannot be read. Nothing of that is saved.
func TestInventorySourceGoneAfterReset(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "base", "")
	put(t, o.Roots[0], "child/file", "")
	second := filepath.Join(t.TempDir(), "second")
	put(t, second, "file", "")
	o.Roots = append(o.Roots, second)
	checkpointRoot(t, o)
	var c cursor
	if err := json.Unmarshal(cursorBody(t, o), &c); err != nil {
		t.Fatal(err)
	}
	queue, err := os.ReadFile(filepath.Join(o.Dir, "directories"))
	if err != nil {
		t.Fatal(err)
	}
	queue[8] ^= 1 // The volume of the first root.
	put(t, o.Dir, "directories", string(queue))
	sum := sha256.Sum256(queue)
	c.QueueHash, c.Skipped = sum[:], 1
	replaceCursor(t, o, c)
	if err := os.Rename(second, second+".gone"); err != nil {
		t.Fatal(err)
	}
	gone := errors.New("gone")
	o.SourceGone = func() error { return gone }
	err = Run(t.Context(), o, func(Record) error { return nil })
	if body := cursorBody(t, o); json.Unmarshal(body, &c) != nil || !errors.Is(err, gone) || c.SeedInventoryComplete {
		t.Fatalf("err %v, saved as complete: %v", err, c.SeedInventoryComplete)
	}
}
