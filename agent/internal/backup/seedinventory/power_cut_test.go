package seedinventory

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Zero bytes read as valid entries of the first root.
func TestRootIdentitiesDamaged(t *testing.T) {
	o := fixture(t)
	// The name fills whole entries, so that zero bytes read as valid ones.
	folder := strings.Repeat("a", queueHeader)
	put(t, o.Roots[0], folder+"/file", "")
	collect(t, o, "path_0/"+folder+"/file")
	dir, err := os.OpenRoot(o.Dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = dir.Close() }()
	name := filepath.Join(o.Dir, "directories")
	whole, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	gaps := 0
	read := func() error {
		gaps = 0
		_, err := RootIdentities(t.Context(), dir, o.Roots, os.Lstat, func(string, error) error { gaps++; return nil })
		return err
	}
	if err := read(); err != nil || gaps != 0 {
		t.Fatal(gaps, err)
	}
	for what, data := range map[string]string{
		"zeroed":              string(make([]byte, len(whole))),
		"zero tail":           string(whole[:queueHeader]) + string(make([]byte, len(whole)-queueHeader)),
		"empty":               "",
		"cut inside an entry": string(whole[:len(whole)-1]),
		"cut between entries": string(whole[:queueHeader]),
	} {
		put(t, o.Dir, "directories", data)
		if err := read(); !errors.Is(err, ErrTorn) {
			t.Errorf("%s: %v", what, err)
		}
	}
	if err := dir.Remove("directories"); err != nil {
		t.Fatal(err)
	}
	if err := read(); !errors.Is(err, ErrTorn) {
		t.Errorf("list missing: %v", err)
	}
	put(t, o.Dir, "directories", string(whole))
	cursor, err := os.ReadFile(filepath.Join(o.Dir, "cursor"))
	if err != nil {
		t.Fatal(err)
	}
	cursor[0] ^= 1
	put(t, o.Dir, "cursor", string(cursor))
	if err := read(); !errors.Is(err, ErrTorn) {
		t.Errorf("wrong checksum: %v", err)
	}
	if err := dir.Remove("cursor"); err != nil {
		t.Fatal(err)
	}
	if err := read(); !errors.Is(err, ErrTorn) {
		t.Errorf("cursor missing: %v", err)
	}
	// The list of an automatic part is alone, with nothing to compare with.
	if err := dir.Remove("segments"); err != nil {
		t.Fatal(err)
	}
	if put(t, o.Dir, "directories", string(whole)); read() != nil {
		t.Error("refused the list of an automatic part")
	}
	put(t, o.Dir, "directories", "")
	if err := read(); !errors.Is(err, ErrTorn) {
		t.Errorf("empty without a cursor: %v", err)
	}
}
