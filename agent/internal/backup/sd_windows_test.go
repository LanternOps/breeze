//go:build windows

package backup

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// TestFileSecurityReturnsSelfRelativeSD proves fileSecurity's output is a
// real self-relative security descriptor (not, say, an empty/zeroed buffer
// that happens to satisfy len(sd)>0): decode it back to SDDL and confirm it
// carries an owner (O:) and a DACL (D:) component, which every NTFS file
// has, and that securityInfoForSD accepts it as self-relative.
func TestFileSecurityReturnsSelfRelativeSD(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "probe.txt")
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	sd, err := fileSecurity(path)
	if err != nil {
		t.Fatalf("fileSecurity: %v", err)
	}
	if len(sd) == 0 {
		t.Fatal("fileSecurity returned an empty security descriptor")
	}
	if _, err := securityInfoForSD(sd, false); err != nil {
		t.Fatalf("captured descriptor rejected by securityInfoForSD: %v", err)
	}
	sddl := sdBytesToSDDLForTest(t, sd)
	if !strings.Contains(sddl, "O:") {
		t.Errorf("SDDL %q has no owner component", sddl)
	}
	if !strings.Contains(sddl, "D:") {
		t.Errorf("SDDL %q has no DACL component", sddl)
	}
}

// TestFileSecurityRoundTrip proves capture→apply is lossless for
// owner/group/DACL AND that applySecurity actually does something: the
// source is seeded with an explicit, protected, non-inherited DACL that no
// freshly created file would ever carry, captured, applied to a fresh file,
// and the fresh file's full O/G/D SDDL must then equal the source's — while
// a third, untouched file's SDDL must differ (proving the equality assertion
// can fail, i.e. a no-op applySecurity would be caught).
func TestFileSecurityRoundTrip(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.txt")
	dst := filepath.Join(dir, "dst.txt")
	untouched := filepath.Join(dir, "untouched.txt")
	for _, p := range []string{src, dst, untouched} {
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Protected (P), two explicit ACEs: BUILTIN\Administrators full control,
	// Authenticated Users read. The seed string also requests AI
	// (auto-inherited), but this SetFileSecurityW seed lacks the matching
	// auto-inherit request bit (native Windows run 2026-09-23).
	// TestRestoreInheritanceRoundTrip exercises the request on restore.
	setFileSDDLForTest(t, src, "D:PAI(A;;FA;;;BA)(A;;FR;;;S-1-5-11)")

	sd, err := fileSecurity(src)
	if err != nil {
		t.Fatalf("fileSecurity(src): %v", err)
	}
	if err := applySecurity(dst, sd); err != nil {
		t.Fatalf("applySecurity(dst): %v", err)
	}
	sd2, err := fileSecurity(dst)
	if err != nil {
		t.Fatalf("fileSecurity(dst) after apply: %v", err)
	}
	sd3, err := fileSecurity(untouched)
	if err != nil {
		t.Fatalf("fileSecurity(untouched): %v", err)
	}

	want := sdBytesToSDDLForTest(t, sd)
	got := sdBytesToSDDLForTest(t, sd2)
	control := sdBytesToSDDLForTest(t, sd3)
	if !strings.Contains(want, "D:P(A;;FA;;;BA)") {
		t.Fatalf("source seed did not take: captured SDDL %q", want)
	}
	if got != want {
		t.Errorf("round-trip mismatch:\n want %q\n  got %q", want, got)
	}
	if control == want {
		t.Errorf("untouched file's SDDL %q equals the seeded source's — the round-trip assertion cannot discriminate", control)
	}
}

// TestApplySecurityRefusesMalformedDescriptor proves a descriptor whose
// internal offsets point past its own buffer is refused before it reaches
// the kernel, and leaves the target's descriptor unchanged.
func TestApplySecurityRefusesMalformedDescriptor(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "target.txt")
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	before, err := fileSecurity(path)
	if err != nil {
		t.Fatal(err)
	}
	// Self-relative header claiming owner/group/DACL at offsets beyond its 20 bytes.
	bad := sdHeader(seSelfRelative|seDACLPresent, 20, 40, 0, 60)
	if err := applySecurity(path, bad); err == nil {
		t.Fatal("applySecurity accepted a descriptor whose offsets exceed its length")
	}
	after, err := fileSecurity(path)
	if err != nil {
		t.Fatal(err)
	}
	if sdBytesToSDDLForTest(t, before) != sdBytesToSDDLForTest(t, after) {
		t.Error("a refused descriptor still changed the target's security")
	}
}

// TestSDPrivilegeScopesRelease proves the capture/restore privilege scopes
// actually enable what they claim and are scoped: INSIDE the scope every
// privilege the token holds is enabled (and hasSecurityPrivilege is true
// when the token holds SeSecurityPrivilege); after release each is back to
// its prior state and hasSecurityPrivilege is false again. A do-nothing
// implementation fails the in-scope assertions.
//
// Skips — loudly — on a non-elevated token that lacks SeBackupPrivilege: the
// in-scope assertions would be vacuous there. The Windows CI gate lists this
// test as must-not-skip, so a non-elevated runner is caught, not passed.
func TestSDPrivilegeScopesRelease(t *testing.T) {
	if !privilegeHeldForTest(t, "SeBackupPrivilege") {
		t.Skip("process token does not hold SeBackupPrivilege (non-elevated runner): privilege-scope assertions would be vacuous — run elevated")
	}
	for _, tc := range []struct {
		name   string
		enable func() func()
		privs  []string
	}{
		{"capture", enableCaptureSDPrivileges, []string{"SeBackupPrivilege", securityPrivName}},
		{"restore", enableRestoreSDPrivileges, []string{"SeRestorePrivilege", "SeTakeOwnershipPrivilege", securityPrivName}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := map[string]bool{}
			for _, p := range tc.privs {
				before[p] = privilegeEnabledForTest(t, p)
			}
			release := tc.enable()
			for _, p := range tc.privs {
				if !privilegeHeldForTest(t, p) {
					continue
				}
				if !privilegeEnabledForTest(t, p) {
					t.Errorf("%s held by the token but not enabled inside the %s scope", p, tc.name)
				}
			}
			if privilegeHeldForTest(t, securityPrivName) && !hasSecurityPrivilege.Load() {
				t.Errorf("hasSecurityPrivilege false inside the %s scope although the token holds %s", tc.name, securityPrivName)
			}
			release()
			release() // idempotent
			if hasSecurityPrivilege.Load() {
				t.Error("hasSecurityPrivilege still true after the last scope released")
			}
			for _, p := range tc.privs {
				if got := privilegeEnabledForTest(t, p); got != before[p] {
					t.Errorf("%s enabled=%v after release, want %v (pre-scope state)", p, got, before[p])
				}
			}
		})
	}
}

// restoredPathForTest maps a manifest SourcePath to where
// RestoreFromSnapshot places it under target.
func restoredPathForTest(t *testing.T, target, sourcePath string) string {
	t.Helper()
	rel, err := restoreRelativePath(sourcePath)
	if err != nil {
		t.Fatalf("restoreRelativePath(%q): %v", sourcePath, err)
	}
	return filepath.Join(target, rel)
}

// TestRestore_AppliesSecurityDescriptor is the real end-to-end path (R38):
// the source is seeded with an explicit protected DACL, captured, carried in
// a hand-built manifest as SDIndex 1, and restored through
// RestoreFromSnapshotContext. The restored file's O/G/D SDDL must equal the
// source's AND differ from a control file restored from the same manifest
// with SDIndex 0 — so a no-op apply is caught. The control also raises the
// one aggregate "no security descriptor recorded" warning.
func TestRestore_AppliesSecurityDescriptor(t *testing.T) {
	src := filepath.Join(t.TempDir(), "probe.txt")
	if err := os.WriteFile(src, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// See TestFileSecurityRoundTrip: AI is requested in the seed but not
	// asserted, since the SetFileSecurityW seed lacks the request bit.
	setFileSDDLForTest(t, src, "D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FR;;;S-1-5-11)")
	sd, err := fileSecurity(src)
	if err != nil {
		t.Fatalf("fileSecurity: %v", err)
	}
	want := sdBytesToSDDLForTest(t, sd)
	if !strings.Contains(want, "D:P(A;;FA;;;BA)") {
		t.Fatalf("source seed did not take: captured SDDL %q", want)
	}

	provider, snapshotID := setupRestoreTestSnapshotWithSD(t,
		[]sdTestFile{
			{name: "probe.txt", content: "x", sourcePath: `C:\probe.txt`, sdIndex: 1},
			{name: "control.txt", content: "y", sourcePath: `C:\control.txt`},
		},
		[]string{base64.StdEncoding.EncodeToString(sd)},
	)
	target := t.TempDir()

	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: snapshotID, TargetPath: target}, nil)
	if err != nil {
		t.Fatalf("RestoreFromSnapshot: %v", err)
	}
	if result.FilesRestored != 2 || result.FilesFailed != 0 {
		t.Fatalf("result = %+v, want 2 restored, 0 failed", result)
	}
	restoredSD, err := fileSecurity(restoredPathForTest(t, target, `C:\probe.txt`))
	if err != nil {
		t.Fatalf("fileSecurity(restored): %v", err)
	}
	controlSD, err := fileSecurity(restoredPathForTest(t, target, `C:\control.txt`))
	if err != nil {
		t.Fatalf("fileSecurity(control): %v", err)
	}
	if got := sdBytesToSDDLForTest(t, restoredSD); got != want {
		t.Errorf("restored SDDL mismatch:\n want %q\n  got %q", want, got)
	}
	if control := sdBytesToSDDLForTest(t, controlSD); control == want {
		t.Errorf("control (SDIndex 0) SDDL %q equals the source's — the assertion cannot discriminate", control)
	}
	agg := 0
	for _, w := range result.Warnings {
		if strings.HasPrefix(w, "1 item inherited permissions from the restore folder because the backup did not contain permission details") {
			agg++
		}
	}
	if agg != 1 {
		t.Errorf("warnings = %v, want exactly one aggregate no-descriptor warning", result.Warnings)
	}
}

// TestRestore_AppliesDirectorySecurityDescriptor proves the directory
// post-pass on the real path: a directory entry's captured protected DACL
// lands on the recreated directory, and the file beneath it is still
// restored (the DACL went on after it was placed).
func TestRestore_AppliesDirectorySecurityDescriptor(t *testing.T) {
	t.Run("selected folder and inherited child", testSelectedFolderSecurity)
	srcDir := filepath.Join(t.TempDir(), "dirsd")
	if err := os.Mkdir(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	setFileSDDLForTest(t, srcDir, "D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FR;;;S-1-5-11)")
	sd, err := fileSecurity(srcDir)
	if err != nil {
		t.Fatalf("fileSecurity(dir): %v", err)
	}
	want := sdBytesToSDDLForTest(t, sd)

	provider, snapshotID := setupRestoreTestSnapshotWithSDEntries(t,
		[]sdTestFile{{name: "child.txt", content: "c", sourcePath: `C:\dirsd\child.txt`}},
		[]SnapshotFile{{SourcePath: `C:\dirsd`, Kind: KindDir, SDIndex: 1}},
		[]string{base64.StdEncoding.EncodeToString(sd)},
	)
	target := t.TempDir()
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: snapshotID, TargetPath: target}, nil)
	if err != nil {
		t.Fatalf("RestoreFromSnapshot: %v", err)
	}
	if result.FilesRestored != 2 || result.FilesFailed != 0 {
		t.Fatalf("result = %+v, want 2 restored, 0 failed", result)
	}
	if b, err := os.ReadFile(restoredPathForTest(t, target, `C:\dirsd\child.txt`)); err != nil || string(b) != "c" {
		t.Fatalf("child not restored: %q, %v", b, err)
	}
	dirSD, err := fileSecurity(restoredPathForTest(t, target, `C:\dirsd`))
	if err != nil {
		t.Fatalf("fileSecurity(restored dir): %v", err)
	}
	if got := sdBytesToSDDLForTest(t, dirSD); got != want {
		t.Errorf("restored dir SDDL mismatch:\n want %q\n  got %q", want, got)
	}
}

// TestRestore_InvalidSecurityDescriptorIsQuarantined: a recorded descriptor
// that does not validate still restores the content, but the file is
// restricted (owner Administrators; SYSTEM and Administrators only) and
// listed, never left with the target's inherited ACL.
func TestRestore_InvalidSecurityDescriptorIsQuarantined(t *testing.T) {
	provider, snapshotID := setupRestoreTestSnapshotWithSD(t,
		[]sdTestFile{{name: "probe.txt", content: "x", sourcePath: `C:\probe.txt`, sdIndex: 1}},
		[]string{base64.StdEncoding.EncodeToString([]byte{0x01, 0x02, 0x03})}, // not a valid SECURITY_DESCRIPTOR
	)
	target := t.TempDir()

	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: snapshotID, TargetPath: target}, nil)
	if err != nil {
		t.Fatalf("RestoreFromSnapshot: %v", err)
	}
	if result.FilesRestored != 1 || result.FilesFailed != 0 {
		t.Fatalf("result = %+v, want 1 restored, 0 failed", result)
	}
	if result.SecurityDescriptorQuarantined != 1 || len(result.SecurityDescriptorQuarantinedPaths) != 1 || result.SecurityDescriptorQuarantinedPaths[0] != `C:\probe.txt` {
		t.Fatalf("quarantined = %d %v, want the probe restricted", result.SecurityDescriptorQuarantined, result.SecurityDescriptorQuarantinedPaths)
	}
	r, err := restoreRelativePath(`C:\probe.txt`)
	if err != nil {
		t.Fatal(err)
	}
	assertQuarantinedForTest(t, filepath.Join(target, r))
}

// sdBytesToSDDLForTest renders a self-relative descriptor's owner, group and
// DACL (never the SACL, which is only captured under SeSecurityPrivilege) as
// SDDL, for equality comparisons in tests.
func sdBytesToSDDLForTest(t *testing.T, sd []byte) string {
	t.Helper()
	if len(sd) == 0 {
		t.Fatal("sdBytesToSDDLForTest: empty security descriptor")
	}
	proc := modadvapi32.NewProc("ConvertSecurityDescriptorToStringSecurityDescriptorW")
	var out *uint16
	const info = ownerSecurityInformation | groupSecurityInformation | daclSecurityInformation
	r1, _, callErr := proc.Call(uintptr(unsafe.Pointer(alignedSD(sd))), 1, info, uintptr(unsafe.Pointer(&out)), 0)
	if r1 == 0 {
		t.Fatalf("ConvertSecurityDescriptorToStringSecurityDescriptorW: %v", callErr)
	}
	defer func() { _, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(out))) }()
	return windows.UTF16PtrToString(out)
}

// setFileSDDLForTest sets path's DACL from sddl via
// ConvertStringSecurityDescriptorToSecurityDescriptorW + SetFileSecurityW.
func setFileSDDLForTest(t *testing.T, path, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString(%q): %v", sddl, err)
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	proc := modadvapi32.NewProc("SetFileSecurityW")
	r1, _, callErr := proc.Call(uintptr(unsafe.Pointer(p)), daclSecurityInformation, uintptr(unsafe.Pointer(sd)))
	if r1 == 0 {
		t.Fatalf("SetFileSecurityW(%q): %v", path, callErr)
	}
}

// privilegeEnabledForTest reports whether name is currently ENABLED on the
// process token (false when the token does not hold it at all).
func privilegeEnabledForTest(t *testing.T, name string) bool {
	t.Helper()
	attrs, held := tokenPrivilegeForTest(t, name)
	return held && attrs&windows.SE_PRIVILEGE_ENABLED != 0
}

// privilegeHeldForTest reports whether the process token holds name at all
// (enabled or not).
func privilegeHeldForTest(t *testing.T, name string) bool {
	t.Helper()
	_, held := tokenPrivilegeForTest(t, name)
	return held
}

// tokenPrivilegeForTest returns name's attributes on the process token, via
// GetTokenInformation(TokenPrivileges), and whether the token holds it.
func tokenPrivilegeForTest(t *testing.T, name string) (attrs uint32, held bool) {
	t.Helper()
	tok := windows.GetCurrentProcessToken()
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	var luid windows.LUID
	if err := windows.LookupPrivilegeValue(nil, namePtr, &luid); err != nil {
		t.Fatalf("LookupPrivilegeValue(%s): %v", name, err)
	}
	var n uint32
	_ = windows.GetTokenInformation(tok, windows.TokenPrivileges, nil, 0, &n)
	if n == 0 {
		t.Fatal("GetTokenInformation size probe returned 0")
	}
	buf := make([]uintptr, (int(n)+int(unsafe.Sizeof(uintptr(0)))-1)/int(unsafe.Sizeof(uintptr(0))))
	if err := windows.GetTokenInformation(tok, windows.TokenPrivileges, (*byte)(unsafe.Pointer(&buf[0])), n, &n); err != nil {
		t.Fatalf("GetTokenInformation: %v", err)
	}
	tp := (*windows.Tokenprivileges)(unsafe.Pointer(&buf[0]))
	for _, la := range unsafe.Slice(&tp.Privileges[0], tp.PrivilegeCount) {
		if la.Luid == luid {
			return la.Attributes, true
		}
	}
	return 0, false
}

// Run under the Windows CI job's named directory-restore test.
func testSelectedFolderSecurity(t *testing.T) {
	if !privilegeHeldForTest(t, "SeRestorePrivilege") {
		t.Skip("setting a SYSTEM owner requires SeRestorePrivilege")
	}
	dir := filepath.Join(t.TempDir(), "folder")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(dir, "child.txt")
	systemFile := filepath.Join(dir, "system.txt")
	func() {
		defer enableRestoreSDPrivileges()()
		desc, err := windows.SecurityDescriptorFromString("O:SYG:BAD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FR;;;AU)")
		if err != nil {
			t.Fatal(err)
		}
		owner, _, err := desc.Owner()
		if err != nil {
			t.Fatal(err)
		}
		group, _, err := desc.Group()
		if err != nil {
			t.Fatal(err)
		}
		acl, _, err := desc.DACL()
		if err != nil {
			t.Fatal(err)
		}
		const info = windows.OWNER_SECURITY_INFORMATION | windows.GROUP_SECURITY_INFORMATION | windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
		if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, info, owner, group, acl, nil); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(child, []byte("data"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(systemFile, []byte("protected"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := windows.SetNamedSecurityInfo(systemFile, windows.SE_FILE_OBJECT, info, owner, group, acl, nil); err != nil {
			t.Fatal(err)
		}
		admin, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
		if err != nil {
			t.Fatal(err)
		}
		if err := windows.SetNamedSecurityInfo(child, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, admin, nil, nil, nil); err != nil {
			t.Fatal(err)
		}
	}()
	read := func(path string) []byte {
		sd, err := fileSecurity(path)
		if err != nil {
			t.Fatal(err)
		}
		return sd
	}
	folderSD, childSD := read(dir), read(child)
	folderText, childText := sdBytesToSDDLForTest(t, folderSD), sdBytesToSDDLForTest(t, childSD)
	if !strings.HasPrefix(folderText, "O:SYG:BAD:P") || !strings.HasPrefix(childText, "O:BA") || !strings.Contains(childText, ";ID;") {
		t.Fatalf("unexpected source descriptors %q and %q", folderText, childText)
	}
	systemText := sdBytesToSDDLForTest(t, read(systemFile))
	if !strings.HasPrefix(systemText, "O:SYG:BAD:P") {
		t.Fatalf("unexpected file permissions %q", systemText)
	}
	root := filepath.Dir(dir)
	other := createTempFile(t, root, "other.txt", "other")
	provider := privateTestLocalProvider(t, t.TempDir())
	manager := NewBackupManager(BackupConfig{Provider: provider, Paths: []string{root}, CaptureSecurityDescriptors: true, StagingDir: privateStreamStage(t, t.TempDir())})
	job, err := manager.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot == nil || job.FilesBackedUp != 4 {
		t.Fatalf("backup = %+v, %v", job, err)
	}
	id := job.Snapshot.ID
	target := t.TempDir()
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: target, SelectedPaths: []string{dir}}, nil)
	if err != nil || result.FilesRestored != 3 || result.FilesFailed != 0 {
		t.Fatalf("restore = %+v, %v", result, err)
	}
	if _, err := os.Stat(restoredPathForTest(t, target, other)); !os.IsNotExist(err) {
		t.Fatalf("unselected item stat = %v", err)
	}
	for path, want := range map[string]string{dir: folderText, child: childText, systemFile: systemText} {
		got := sdBytesToSDDLForTest(t, read(restoredPathForTest(t, target, path)))
		if got != want {
			t.Errorf("%s got %q, want %q", path, got, want)
		}
	}
}

func TestRestoreInheritanceRoundTrip(t *testing.T) {
	defer enableRestoreSDPrivileges()()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	for _, acl := range []string{"D", "S"} {
		t.Run(acl, func(t *testing.T) {
			if acl == "S" && !hasSecurityPrivilege.Load() {
				t.Skip("audit capture requires SeSecurityPrivilege")
			}
			for _, flags := range []string{"AI", "PAI", "P", ""} {
				t.Run("flags_"+flags, func(t *testing.T) {
					base := t.TempDir()
					want := acl + ":" + flags + "("
					sddl := want + "A;;FA;;;" + user.User.Sid.String() + ")"
					if acl == "S" {
						sddl = want + "AU;SA;FR;;;WD)"
					}
					desc, err := windows.SecurityDescriptorFromString(sddl)
					if err != nil {
						t.Fatal(err)
					}
					if got := desc.String(); !strings.Contains(got, want) {
						t.Fatalf("fixture %q, want %q", got, want)
					}
					raw := unsafe.Slice((*byte)(unsafe.Pointer(desc)), desc.Length())
					if acl == "D" && flags == "" {
						// Windows reports an access list with neither flag as
						// protected unless its entries are the ones the parent
						// hands down (GetSecurityInfo, which the backup reads
						// through). So the only flagless list a backup can hold
						// is that of an ordinary inherited file: use one.
						seed := filepath.Join(base, "seed")
						if err := os.WriteFile(seed, []byte("seed"), 0600); err != nil {
							t.Fatal(err)
						}
						captured, err := fileSecurity(seed)
						if err != nil {
							t.Fatal(err)
						}
						if got := alignedSD(captured).String(); !strings.Contains(got, want) {
							t.Skipf("a new file here is not flagless: %q", got)
						}
						raw = captured
					}
					applier, err := securityApplier(raw)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.Mkdir(filepath.Join(base, "dir"), 0700); err != nil {
						t.Fatal(err)
					}
					if err := securefs.ApplyDirSecurity(base, "dir", *applier); err != nil {
						t.Fatal(err)
					}
					src := filepath.Join(base, "source")
					if err := os.WriteFile(src, []byte("data"), 0600); err != nil {
						t.Fatal(err)
					}
					if warnings, err := securefs.InstallFileWithSecurity(base, "file", src, 0600, time.Time{}, nil, 0, applier); err != nil || len(warnings) > 0 {
						t.Fatalf("install: %v %v", err, warnings)
					}
					names := []string{"dir", "file"}
					if acl == "D" && flags == "" {
						// File entries inherited by a file carry no folder
						// inheritance flags, so a folder's own view of them
						// differs by design; the folder case is covered by
						// the flagged subtests.
						names = []string{"file"}
					}
					for _, name := range names {
						captured, err := fileSecurity(filepath.Join(base, name))
						if err != nil {
							t.Fatal(err)
						}
						table := newSDTable()
						slot := table.index(captured)
						saved, err := base64.StdEncoding.DecodeString(table.encoded()[slot-1])
						if err != nil {
							t.Fatal(err)
						}
						if got := alignedSD(saved).String(); !strings.Contains(got, want) {
							t.Errorf("%s captured %q, want %q", name, got, want)
						}
					}
				})
			}
		})
	}
}
