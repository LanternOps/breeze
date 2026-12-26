package securefs

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestInspectTellsItemsApart(t *testing.T) {
	base := t.TempDir()
	for _, name := range []string{"a", "b"} {
		if err := os.WriteFile(filepath.Join(base, name), []byte("same"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(base, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(base, "a"), filepath.Join(base, "hard")); err != nil {
		t.Fatal(err)
	}
	look := func(name string) Item {
		item, err := Inspect(base, name)
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	a, b, dir := look("a"), look("b"), look("dir")
	if a.Kind != ItemFile || a.Size != 4 || !a.ID.Known() || a.ID == b.ID || a != look("a") {
		t.Fatalf("files = %+v %+v", a, b)
	}
	if hard := look("hard"); hard != a {
		t.Fatalf("hard link = %+v, want %+v", hard, a)
	}
	if dir.Kind != ItemDir || !dir.ID.Known() || dir.ID == a.ID {
		t.Fatalf("folder = %+v", dir)
	}
	if err := os.Symlink("a", filepath.Join(base, "link")); err != nil {
		t.Skipf("cannot create a link: %v", err)
	}
	if link := look("link"); link.Kind != ItemLink || link.ID == a.ID {
		t.Fatalf("link = %+v", link)
	}
	for _, name := range []string{"missing", "a/below", "../a", ""} {
		if item, err := Inspect(base, name); err == nil {
			t.Errorf("%q = %+v, want an error", name, item)
		}
	}
}

// Some file systems and servers answer zero or all ones when they have no
// identity for an item.
func TestFileIDKnown(t *testing.T) {
	ones := FileID{Volume: 1}
	for i := range ones.Index {
		if ones.Known() != (i > 0 && i != 8) {
			t.Errorf("%d bytes of ones: known = %v", i, ones.Known())
		}
		ones.Index[i] = 0xff
	}
	if ones.Known() {
		t.Error("all ones is known")
	}
}

// Check sees what stands there before it is changed and can refuse. The
// Placement then says what is there.
func TestPlacement(t *testing.T) {
	base, work := t.TempDir(), t.TempDir()
	refusal := errors.New("refused")
	install := map[string]func(name string, at *Placement) error{
		"file": func(name string, at *Placement) error {
			staged := filepath.Join(work, "staged")
			if err := os.WriteFile(staged, []byte("new"), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := InstallFileWithSecurityProgress(base, name, staged, 0o600, time.Time{}, nil, 0, nil, nil, at)
			return err
		},
		"link": func(name string, at *Placement) error {
			_, err := InstallSymlinkAt(base, name, "target", nil, at)
			return err
		},
		"folder": func(name string, at *Placement) error {
			return InstallDirAt(base, name, 0o700, true, nil, time.Time{}, at)
		},
	}
	kinds := map[string]ItemKind{"file": ItemFile, "link": ItemLink, "folder": ItemDir}
	for kind, put := range install {
		t.Run(kind, func(t *testing.T) {
			name := filepath.Join("sub", kind)
			seen := 0
			at := &Placement{Check: func(Item) error { seen++; return nil }}
			if err := put(name, at); err != nil {
				t.Fatal(err)
			}
			if kind != "folder" && seen != 0 {
				t.Error("Check ran although nothing was there")
			}
			now, err := Inspect(base, name)
			if err != nil || at.Item.ID != now.ID || at.Item.Kind != kinds[kind] || !now.ID.Known() {
				t.Fatalf("placed %+v, there is %+v %v", at.Item, now, err)
			}
			var before Item
			err = put(name, &Placement{Check: func(item Item) error { before = item; return refusal }})
			if !errors.Is(err, refusal) || before != now {
				t.Fatalf("err = %v, saw %+v, want %+v", err, before, now)
			}
			if after, err := Inspect(base, name); err != nil || after != now {
				t.Fatalf("changed to %+v %v", after, err)
			}
			if left, err := os.ReadDir(filepath.Join(base, "sub")); err != nil || len(left) == 0 {
				t.Fatal(err)
			} else {
				for _, e := range left {
					if len(e.Name()) > len("folder") {
						t.Errorf("left over: %s", e.Name())
					}
				}
			}
			if err := put(name, &Placement{Check: func(Item) error { return nil }}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
