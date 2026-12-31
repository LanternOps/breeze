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
	put(t, o.Roots[0], "file", "")
	collect(t, o, "path_0/file")
	dir, err := os.OpenRoot(o.Dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = dir.Close() }()
	read := func() (map[int]RootIdentity, error) {
		return RootIdentities(t.Context(), dir, o.Roots, os.Lstat, func(path string, err error) error {
			t.Errorf("gap at %s: %v", path, err)
			return nil
		})
	}
	name := filepath.Join(o.Dir, "directories")
	whole, err := os.ReadFile(name)
	if err != nil || len(whole) != queueHeader {
		t.Fatal(len(whole), err)
	}
	if checks, err := read(); err != nil || !checks[0].Recorded {
		t.Fatal(checks, err)
	}
	put(t, o.Dir, "directories", string(make([]byte, queueHeader)))
	checks, err := read()
	if err != nil || checks[0].Recorded {
		t.Fatal("zero bytes taken as a volume", checks, err)
	}
	info, err := os.Lstat(o.Roots[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := checks[0].Check(o.Roots[0], info); err != nil {
		t.Fatal(err)
	}
	for what, data := range map[string]string{
		"zero tail": string(whole) + string(make([]byte, queueHeader)),
		"cut off":   string(whole[:20]),
	} {
		put(t, o.Dir, "directories", data)
		if _, err := read(); !errors.Is(err, ErrTorn) {
			t.Errorf("%s: %v", what, err)
		}
	}
}
