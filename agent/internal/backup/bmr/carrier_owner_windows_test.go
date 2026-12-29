package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/backup"
)

const usersSID = "S-1-5-32-545" // The group of all ordinary accounts.

// setOwner gives what stands at path, a junction itself, to the account sid.
func setOwner(t *testing.T, path, sid string) {
	t.Helper()
	defer enableRestorePrivilege()()
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	owner, err := windows.StringToSid(sid)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, windows.WRITE_OWNER, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err == nil {
		err = windows.SetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, owner, nil, nil, nil)
		_ = windows.CloseHandle(h)
	}
	if err != nil {
		if os.Getenv("CI") != "" {
			t.Fatal(err)
		}
		t.Skipf("this account cannot set an owner: %v", err)
	}
}

// The snapshot records no owner on Windows: a junction that the recovery is
// to create gives way, and one that stands is judged by its own owner.
func TestRecoveryLinks_WhichJunctionsCarryOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	const admins = "S-1-5-32-544"
	for _, c := range []struct {
		name                   string
		folder, stands, target string // owners, "": missing
		carries                bool
	}{
		{name: "missing, the system's folder", folder: admins, target: admins},
		{name: "missing, folder missing", target: admins},
		{name: "the administrators'", folder: admins, stands: admins, target: admins, carries: true},
		{name: "the administrators', to a user's folder", folder: admins, stands: admins, target: usersSID, carries: true},
		{name: "the administrators', target missing", folder: admins, stands: admins, carries: true},
		{name: "a user's in the system's folder", folder: admins, stands: usersSID, target: admins},
		{name: "a user's, to his folder", folder: usersSID, stands: usersSID, target: usersSID, carries: true},
		{name: "in a user's folder", folder: usersSID, stands: admins, target: admins},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			home, place := filepath.Join(root, "home"), filepath.Join(root, "place")
			cur := filepath.Join(home, "cur")
			for name, sid := range map[string]string{home: c.folder, place: c.target} {
				if sid == "" {
					continue
				}
				if err := os.Mkdir(name, 0o755); err != nil {
					t.Fatal(err)
				}
				setOwner(t, name, sid)
			}
			if c.stands != "" {
				plantJunction(t, home, "cur", place)
				setOwner(t, cur, c.stands)
			}
			for run := 1; run <= 2; run++ {
				res := recoverLinks(t, false, nil, []backup.SnapshotJunction{{SourcePath: cur, Target: place}},
					linkFile{path: filepath.Join(cur, "sub", "a.txt"), content: "a"})
				_, err := os.Lstat(filepath.Join(place, "sub", "a.txt"))
				if c.carries != (err == nil) {
					t.Fatalf("run %d: at the place %v, %+v", run, err, res)
				}
				if !c.carries && c.stands != "" {
					if res.Status != "partial" || !strings.Contains(strings.Join(res.Warnings, "\n"), "the link "+cur+" leads to") {
						t.Fatalf("run %d: %+v", run, res)
					}
					if target, err := os.Readlink(cur); err != nil || !strings.EqualFold(target, place) {
						t.Fatalf("run %d: the junction leads to %q %v", run, target, err)
					}
					continue
				}
				wantFile(t, filepath.Join(cur, "sub", "a.txt"), "a")
				if noted := strings.Contains(linkNotes(res), cur); res.Status != "completed" || c.carries == noted {
					t.Fatalf("run %d: %+v", run, res)
				}
			}
		})
	}
}

// Another junction stands where a recorded one belongs. Content that comes
// under another name of the place goes through it only if it may.
func TestRecoveryLinks_AnotherJunctionAtARecordedPlaceOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	const admins = "S-1-5-32-544"
	for _, c := range []struct {
		name                  string
		folder, stands, other string // owners
		follows               bool
	}{
		{name: "the administrators'", folder: admins, stands: admins, other: admins, follows: true},
		{name: "a user's to his folder", folder: usersSID, stands: usersSID, other: usersSID, follows: true},
		{name: "a user's to the system's folder", folder: usersSID, stands: usersSID, other: admins},
		{name: "a user's in the system's folder", folder: admins, stands: usersSID, other: admins},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			at := func(name string) string { return filepath.Join(root, name) }
			for name, sid := range map[string]string{"home": c.folder, "other": c.other, "place": admins} {
				if err := os.Mkdir(at(name), 0o755); err != nil {
					t.Fatal(err)
				}
				setOwner(t, at(name), sid)
			}
			cur := filepath.Join(at("home"), "cur")
			plantJunction(t, at("home"), "cur", at("other"))
			setOwner(t, cur, c.stands)
			plantJunction(t, root, "alias", at("home")) // Only the machine has it.
			res := recoverLinks(t, false, nil, []backup.SnapshotJunction{{SourcePath: cur, Target: at("place")}},
				linkFile{path: filepath.Join(at("alias"), "cur", "sub", "a.txt"), content: "a"})
			if left, err := os.ReadDir(at("place")); err != nil || len(left) != 0 {
				t.Fatalf("written to the recorded place: %v %v, %+v", left, err, res)
			}
			if c.follows {
				wantFile(t, filepath.Join(at("other"), "sub", "a.txt"), "a")
				return
			}
			if left, err := os.ReadDir(at("other")); err != nil || len(left) != 0 {
				t.Fatalf("written through the junction: %v %v, %+v", left, err, res)
			}
			if said := strings.Join(res.Warnings, "\n"); res.Status != "partial" || !strings.Contains(said, "the link "+cur+" leads to "+at("other")) {
				t.Fatalf("%+v", res)
			}
		})
	}
}

// A junction has an owner of its own, whatever it leads to.
func TestOwnerOf_OnWindows(t *testing.T) {
	root := t.TempDir()
	place, cur := filepath.Join(root, "place"), filepath.Join(root, "cur")
	if err := os.Mkdir(place, 0o755); err != nil {
		t.Fatal(err)
	}
	plantJunction(t, root, "cur", place)
	for _, c := range [][2]string{{usersSID, "S-1-5-18"}, {"S-1-5-32-544", usersSID}} {
		setOwner(t, cur, c[0])
		setOwner(t, place, c[1])
		for i, name := range []string{cur, place} {
			want := c[i]
			if want != usersSID {
				want = systemOwner
			}
			if got := ownerOf(name); got != want {
				t.Errorf("%s of %s: %q", name, c[i], got)
			}
		}
	}
	if ownerOf(os.Getenv("SystemRoot")) != systemOwner || ownerOf(filepath.Join(root, "missing")) != unknownOwner {
		t.Error("the Windows folder, or a missing one")
	}
}

// A folder that another program holds gets its attributes as well.
func TestRecoveryLinks_FolderInUseOnWindows(t *testing.T) {
	folder := filepath.Join(t.TempDir(), "held")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(folder)
	if err != nil {
		t.Fatal(err)
	}
	held, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		t.Fatal(err)
	}
	err = restoreContentlessEntry(folder, manifestFile{Kind: "dir", ModeBits: 0o755, WinAttrs: windows.FILE_ATTRIBUTE_HIDDEN})
	if closeErr := windows.CloseHandle(held); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	if attrs, err := windows.GetFileAttributes(name); err != nil || attrs&windows.FILE_ATTRIBUTE_HIDDEN == 0 {
		t.Fatalf("attributes %x %v", attrs, err)
	}
}
