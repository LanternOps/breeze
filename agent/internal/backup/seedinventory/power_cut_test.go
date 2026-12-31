package seedinventory

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// Zero bytes read as valid entries of the first root.
func TestRootIdentitiesDamaged(t *testing.T) {
	o := fixture(t)
	put(t, o.Roots[0], "a/file", "")
	put(t, o.Roots[0], "b/file", "")
	collect(t, o, "path_0/a/file", "path_0/b/file")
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
}
