//go:build windows

package cmdstore

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"golang.org/x/sys/windows"
)

// aceTrustees returns the trustees of path's access list.
func aceTrustees(t *testing.T, path string) (sddl string, trustees []string) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	must(t, err)
	sddl = sd.String()
	for _, m := range regexp.MustCompile(`\(([^;]*);[^;]*;[^;]*;[^;]*;[^;]*;([^)]*)\)`).FindAllStringSubmatch(sddl, -1) {
		if m[1] != "A" {
			t.Fatalf("%s has an entry that is not an allow entry: %s", path, sddl)
		}
		trustees = append(trustees, m[2])
	}
	return sddl, trustees
}

// The directory and every file in it grant access to SYSTEM and the
// Administrators group only, plus the test process's own account, which is not
// SYSTEM here (the agent service's is).
func TestDirAclSystemAndAdministratorsOnly(t *testing.T) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	must(t, err)
	allowed := map[string]bool{"SY": true, "BA": true, "LA": true, user.User.Sid.String(): true}
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	must(t, s.Accept(newID(), "x"))
	dir := filepath.Join(root, dirName)
	check := func() {
		t.Helper()
		entries, err := os.ReadDir(dir)
		must(t, err)
		if len(entries) != 3 {
			t.Fatalf("store holds %v, want header, log and reserve", entries)
		}
		paths := []string{dir}
		for _, e := range entries {
			paths = append(paths, filepath.Join(dir, e.Name()))
		}
		for _, path := range paths {
			sddl, trustees := aceTrustees(t, path)
			seen := map[string]bool{}
			for _, trustee := range trustees {
				if !allowed[trustee] {
					t.Fatalf("%s grants access to %s: %s", path, trustee, sddl)
				}
				seen[trustee] = true
			}
			if !seen["SY"] || !seen["BA"] {
				t.Fatalf("%s lacks SYSTEM or Administrators: %s", path, sddl)
			}
		}
	}
	check()
	must(t, s.Close())

	// An entry added from outside between two starts is removed at the next.
	sd, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;WD)")
	must(t, err)
	dacl, _, err := sd.DACL()
	must(t, err)
	must(t, windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil))
	mustOpen(t, root, testAgent, c.options())
	check()
}

func TestPermissionCheckFailureMeansNoStore(t *testing.T) {
	root := t.TempDir()
	must(t, os.WriteFile(filepath.Join(root, dirName), []byte("x"), 0o600))
	if _, _, err := Open(root, testAgent, newClocks().options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open = %v, want ErrNoDurableStore", err)
	}
}
