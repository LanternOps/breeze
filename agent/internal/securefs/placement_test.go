package securefs

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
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

// Only "nothing there" lets an install go on without a look.
func TestPlacementLookFails(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{{fs.ErrNotExist, true}, {fs.ErrPermission, false}, {errors.New("read failure"), false}} {
		at := &Placement{Check: func(Item) error { t.Error("checked"); return nil }}
		if err := at.check(func() (Item, error) { return Item{}, tc.err }); (err == nil) != tc.want || at.Found {
			t.Errorf("%v: err = %v, found = %v", tc.err, err, at.Found)
		}
	}
}

// A link that was right already is not the install's own.
func TestPlacementOfALinkLeftInPlace(t *testing.T) {
	base := t.TempDir()
	for i, own := range []bool{true, false} {
		var at Placement
		if _, err := InstallSymlinkAt(base, "link", "target", nil, &at); err != nil {
			t.Fatal(err)
		}
		if at.Item.ID.Known() != own {
			t.Errorf("run %d: item = %+v", i, at.Item)
		}
	}
}

func TestListNames(t *testing.T) {
	base := t.TempDir()
	if err := os.Mkdir(filepath.Join(base, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	want := []string{}
	for i := range 1500 { // more than one page
		name := fmt.Sprintf("Name%04d", i)
		want = append(want, name)
		if err := os.WriteFile(filepath.Join(base, "sub", name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var got []string
	list := func(relative string) error {
		got = nil
		return ListNames(base, relative, func(name string) error { got = append(got, name); return nil })
	}
	if err := list("sub"); err != nil {
		t.Fatal(err)
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("%d names, want %d", len(got), len(want))
	}
	if err := list("."); err != nil || !slices.Equal(got, []string{"sub"}) {
		t.Fatalf("base = %q %v", got, err)
	}
	if err := os.Symlink("sub", filepath.Join(base, "link")); err != nil {
		t.Fatal(err)
	}
	for _, relative := range []string{"missing", "link", "../x", "sub/Name0000"} {
		if err := list(relative); err == nil {
			t.Errorf("%s: no error", relative)
		}
	}
	stop := errors.New("stop")
	if err := ListNames(base, "sub", func(string) error { return stop }); !errors.Is(err, stop) {
		t.Fatalf("err = %v", err)
	}
}
