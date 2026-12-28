package linkcontent

import (
	"errors"
	"path/filepath"
	"slices"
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
		if left, err := links.LeftOut("C:", filepath.FromSlash(path)); left != want || err != nil {
			t.Errorf("%s left out = %v %v, want %v", path, left, err, want)
		}
	}
	for _, place := range []Place{PlainFolder, Other} { // not the file it stands for
		notes, err := links.Notes(func(visit func(Noted) error) error {
			return visit(Noted{"C:", "file", "/file", "v1", func() Place { return place }})
		})
		if err != nil || len(notes) != 1 || !strings.Contains(notes[0], "could not be restored there") {
			t.Fatalf("notes = %q %v", notes, err)
		}
	}
	places := map[string]Place{"file": PlainFile, "folder": PlainFolder, "outer": Other}
	notes, err := links.Notes(func(visit func(Noted) error) error {
		for _, path := range []string{"file", "folder", "outer", "neighbour"} { // the last one was created
			if err := visit(Noted{"C:", filepath.FromSlash(path), "/" + path, "v1", func() Place { return places[path] }}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil || len(notes) != 3 {
		t.Fatalf("notes = %q %v", notes, err)
	}
	for i, want := range [][2]string{
		{"Breeze restores the file, not the link", ": /file (led to v1)"},
		{"ordinary folder", ": /folder (led to v1)"},
		{"could not be restored there", ": /outer (led to v1)"},
	} {
		if !strings.HasPrefix(notes[i], "1 link(s)") || !strings.Contains(notes[i], want[0]) || !strings.HasSuffix(notes[i], want[1]) {
			t.Errorf("note %q, want %q", notes[i], want)
		}
	}
}

// Content at the link's path counts for more than content below it, in
// either order, and two volumes that follow each other stay apart.
func TestLinks_OnlyBelow(t *testing.T) {
	entries := []Entry{
		{"C:", "both", Link}, {"C:", "both/a", File}, {"C:", "both", Folder},
		{"C:", "below", Link}, {"D:", "below", Link}, {"C:", "below/a", File}, {"D:", "below/a", File},
		{"D:", "at", Link}, {"D:", "at", File},
	}
	for range 2 {
		links, err := Find(walkOf(entries...), MapIndex{}, strings.ToUpper)
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			group, path string
			want        bool
		}{{"C:", "both", false}, {"C:", "below", true}, {"D:", "below", true}, {"D:", "at", false}} {
			if _, only, err := links.OnlyBelow(tc.group, tc.path); only != tc.want || err != nil {
				t.Errorf("%s %s only below = %v %v, want %v", tc.group, tc.path, only, err, tc.want)
			}
		}
		slices.Reverse(entries)
	}
	links, err := Find(walkOf(Entry{"", "Cur", Link}, Entry{"", "cur/a", File}), MapIndex{}, strings.ToUpper)
	if err != nil {
		t.Fatal(err)
	}
	if spelling, only, err := links.OnlyBelow("", "Cur"); spelling != "cur" || !only || err != nil {
		t.Fatalf("spelling = %q %v %v", spelling, only, err)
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
