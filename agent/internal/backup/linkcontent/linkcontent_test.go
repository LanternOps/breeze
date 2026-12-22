package linkcontent

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func walkOf(entries ...Entry) Walk {
	return func(_ bool, visit func(Entry) error) error {
		for _, e := range entries {
			e.Path = filepath.FromSlash(e.Path)
			if err := visit(e); err != nil {
				return err
			}
		}
		return nil
	}
}

func TestLinks_RuleAndNotes(t *testing.T) {
	links, err := Find(walkOf(
		Entry{"C:", "file", Link}, Entry{"C:", "file", File},
		Entry{"C:", "folder", Link}, Entry{"C:", "folder/sub/a", File},
		Entry{"C:", "outer", Link}, Entry{"C:", "outer/inner", Link},
		Entry{"C:", "refusedbelow", Link}, Entry{"C:", "refusedbelow/x", Refused},
		Entry{"C:", "neighbour", Link}, Entry{"C:", "neighbour2/a", File},
		Entry{"C:", "group", Link}, Entry{"D:", "group", File},
	), MapIndex{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if links.Certain != 3 {
		t.Fatalf("certain = %d, want 3", links.Certain)
	}
	for path, want := range map[string]bool{
		"file": true, "folder": true, "outer": true, "outer/inner": false,
		"refusedbelow": false, "refusedbelow/x": false, "neighbour": false, "group": false,
	} {
		if left, err := links.LeftOut("C:", filepath.FromSlash(path), "/"+path); left != want || err != nil {
			t.Errorf("%s left out = %v %v, want %v", path, left, err, want)
		}
	}
	notes := links.Notes()
	if len(notes) != 2 || !strings.HasPrefix(notes[0], "1 link(s)") || !strings.HasSuffix(notes[0], ": /file") {
		t.Fatalf("notes = %q", notes)
	}
	if !strings.HasPrefix(notes[1], "2 link(s)") || !strings.Contains(notes[1], "no longer reachable") || !strings.Contains(notes[1], "/folder") {
		t.Fatalf("notes = %q", notes)
	}
}

type brokenIndex struct{ MapIndex }

func (brokenIndex) Get(string) (string, bool, error) {
	return "", false, errors.New("synthetic read failure")
}

func TestFind_IndexErrorIsReported(t *testing.T) {
	if _, err := Find(walkOf(Entry{"", "a", Link}, Entry{"", "a", File}), brokenIndex{MapIndex{}}, nil); err == nil {
		t.Fatal("no error")
	}
}
