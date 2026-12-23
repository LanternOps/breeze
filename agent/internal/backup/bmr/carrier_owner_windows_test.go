package bmr

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const usersSID = "S-1-5-32-545" // The group of all ordinary accounts.

// setSecurity gives path the owner and access list of sddl.
func setSecurity(t *testing.T, path, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	what := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION)
	owner, _, _ := sd.Owner()
	if owner != nil {
		what |= windows.OWNER_SECURITY_INFORMATION
	}
	defer enableRestorePrivilege()()
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, what, owner, nil, dacl, nil); err != nil {
		if os.Getenv("CI") != "" {
			t.Fatal(err)
		}
		t.Skipf("this account cannot set an owner: %v", err)
	}
}

const (
	systemFolder = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	usersFolder  = "O:BUD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;BU)"
	// A profile folder can look like this, and the root of a drive: the
	// system's, but others can create something in it.
	openFolder = "O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;LC;;;BU)"
)

// The snapshot records no owner on Windows: the folder of a link tells who
// can have made it.
func TestRecoveryLinks_WhichJunctionsCarryOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	for _, c := range []struct {
		name, folder, place string // "": missing
		standing, carries   bool
	}{
		{name: "in the system's folder", folder: systemFolder, place: systemFolder, carries: true},
		{name: "in the system's folder, place missing", folder: systemFolder, carries: true},
		{name: "in a user's folder", folder: usersFolder, place: systemFolder},
		{name: "in a user's folder, to his folder", folder: usersFolder, place: usersFolder, carries: true},
		{name: "in a user's folder, place missing", folder: usersFolder},
		{name: "in a folder where users can create", folder: openFolder, place: systemFolder},
		{name: "in a user's folder, standing", folder: usersFolder, place: systemFolder, standing: true, carries: true},
		{name: "folder missing", place: systemFolder},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			home, place := filepath.Join(root, "home"), filepath.Join(root, "place")
			cur := filepath.Join(home, "cur")
			for name, sddl := range map[string]string{home: c.folder, place: c.place} {
				if sddl == "" {
					continue
				}
				if err := os.Mkdir(name, 0o755); err != nil {
					t.Fatal(err)
				}
				setSecurity(t, name, sddl)
			}
			if c.standing {
				plantJunction(t, home, "cur", place)
			}
			for run := 1; run <= 2; run++ {
				res := recoverLinksOwned(t, false, nil, []backup.SnapshotJunction{{SourcePath: cur, Target: place}},
					func(p providers.BackupProvider) providers.BackupProvider { return p },
					linkFile{path: filepath.Join(cur, "sub", "a.txt"), content: "a"})
				if res.Status != "completed" || res.FailedFiles != 0 {
					t.Fatalf("run %d: %+v", run, res)
				}
				wantFile(t, filepath.Join(cur, "sub", "a.txt"), "a")
				_, err := os.Lstat(filepath.Join(place, "sub", "a.txt"))
				if noted := strings.Contains(linkNotes(res), cur); c.carries != (err == nil) || c.carries == noted {
					t.Fatalf("run %d: at the place %v, notes %q", run, err, linkNotes(res))
				}
			}
		})
	}
}

func TestPathOwner_OnWindows(t *testing.T) {
	for name, want := range map[string]struct {
		owner string
		open  bool
	}{systemFolder: {}, usersFolder: {usersSID, true}, openFolder: {"", true}} {
		folder := t.TempDir()
		setSecurity(t, folder, name)
		owner, others, err := pathOwner(folder)
		if err != nil || owner != want.owner || (len(others) == 1 && others[0] == usersSID) != want.open {
			t.Errorf("%s: %q %q %v", name, owner, others, err)
		}
	}
	owner, others, err := pathOwner(os.Getenv("SystemRoot"))
	if err != nil || owner != systemOwner || len(others) != 0 {
		t.Errorf("the Windows folder: %q %q %v", owner, others, err)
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
