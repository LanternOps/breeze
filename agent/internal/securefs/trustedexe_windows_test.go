//go:build windows

package securefs

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	sddlAdmins   = "(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	sddlAdminDir = "O:BAG:BAD:PAI" + sddlAdmins
)

// programFilesDir is a new folder under Program Files. The test's own
// temporary folder is no use here: it lies in a user profile, which its user
// can change, so everything in it is refused.
func programFilesDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp(os.Getenv("ProgramFiles"), "breeze-trustedexe-test-")
	if err != nil {
		if os.Getenv("CI") == "" && errors.Is(err, os.ErrPermission) {
			t.Skip("needs an administrator")
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	setSecurity(t, dir, sddlAdminDir)
	return dir
}

func setSecurity(t *testing.T, path, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("%s: %v", sddl, err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		t.Fatal(err)
	}
	info := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION)
	if owner != nil {
		info |= windows.OWNER_SECURITY_INFORMATION
	}
	dacl, _, err := sd.DACL()
	if err != nil && !errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, info, owner, nil, dacl, nil); err != nil {
		t.Fatalf("set %s on %s: %v", sddl, path, err)
	}
}

func makeDir(t *testing.T, path, sddl string) string {
	t.Helper()
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}
	setSecurity(t, path, sddl)
	return path
}

func makeFile(t *testing.T, path, sddl string) string {
	t.Helper()
	if err := os.WriteFile(path, []byte("fixture; never executed"), 0o644); err != nil {
		t.Fatal(err)
	}
	setSecurity(t, path, sddl)
	return path
}

func currentUser(t *testing.T) string {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	return user.User.Sid.String()
}

func requireTrusted(t *testing.T, path, want string) {
	t.Helper()
	exe, err := OpenTrustedExecutable(path)
	if err != nil {
		t.Fatalf("%s must be accepted: %v", path, err)
	}
	defer func() { _ = exe.Close() }()
	if !strings.EqualFold(exe.Path, want) {
		t.Fatalf("resolved to %s, want %s", exe.Path, want)
	}
	if err := CheckTrustedExecutable(path); err != nil {
		t.Fatalf("%s must pass the full check: %v", path, err)
	}
}

func requireRefused(t *testing.T, path string) {
	t.Helper()
	requireError(t, path, ErrNotProtected)
}

func requireError(t *testing.T, path string, want error) {
	t.Helper()
	exe, err := OpenTrustedExecutable(path)
	if err == nil {
		_ = exe.Close()
		t.Fatalf("%s must be refused", path)
	}
	if !errors.Is(err, want) {
		t.Fatalf("%s: got %v, want %v", path, err, want)
	}
}

// setLinkSecurity sets the security of a link itself, not of what it leads to.
func setLinkSecurity(t *testing.T, path, sddl string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatal(err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	f, err := openPath(path, windows.READ_CONTROL|windows.WRITE_DAC|windows.WRITE_OWNER)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	if err := windows.SetSecurityInfo(windows.Handle(f.Fd()), windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		owner, nil, dacl, nil); err != nil {
		t.Fatal(err)
	}
}

func makeJunction(t *testing.T, link, target, sddl string) string {
	t.Helper()
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v %s", err, out)
	}
	t.Cleanup(func() { _ = os.Remove(link) })
	setLinkSecurity(t, link, sddl)
	return link
}

func TestTrustedExecutableAcceptsProtectedLocations(t *testing.T) {
	base := programFilesDir(t)
	requireTrusted(t, makeFile(t, filepath.Join(base, "tool.exe"), sddlAdminDir), filepath.Join(base, "tool.exe"))

	// A program that comes with Windows, in the largest folder it can be in.
	system, err := windows.GetSystemDirectory()
	if err != nil {
		t.Fatal(err)
	}
	requireTrusted(t, filepath.Join(system, "where.exe"), filepath.Join(system, "where.exe"))

	// Users may add to the folder above, as they may in the drive root.
	above := makeDir(t, filepath.Join(base, "above"), sddlAdminDir+"(A;;0x6;;;BU)")
	inner := makeDir(t, filepath.Join(above, "inner"), sddlAdminDir)
	requireTrusted(t, makeFile(t, filepath.Join(inner, "tool.exe"), sddlAdminDir), filepath.Join(inner, "tool.exe"))

	// Entries that only apply to new children do not open the folder itself.
	inherit := makeDir(t, filepath.Join(base, "inherit"), sddlAdminDir+"(A;OICIIO;FA;;;CO)")
	requireTrusted(t, makeFile(t, filepath.Join(inherit, "tool.exe"), sddlAdminDir), filepath.Join(inherit, "tool.exe"))
}

func TestTrustedExecutableRefusesOpenLocations(t *testing.T) {
	base := programFilesDir(t)
	me := currentUser(t)
	for name, c := range map[string]struct{ folder, file string }{
		"users-add-files":          {sddlAdminDir + "(A;;0x2;;;BU)", sddlAdminDir},
		"users-add-folders":        {sddlAdminDir + "(A;;0x4;;;AU)", sddlAdminDir},
		"users-delete-children":    {sddlAdminDir + "(A;;0x40;;;BU)", sddlAdminDir},
		"users-write-file":         {sddlAdminDir, sddlAdminDir + "(A;;0x2;;;BU)"},
		"users-delete-file":        {sddlAdminDir, sddlAdminDir + "(A;;SD;;;BU)"},
		"users-attributes-folder":  {sddlAdminDir + "(A;;0x100;;;BU)", sddlAdminDir},
		"users-permissions-file":   {sddlAdminDir, sddlAdminDir + "(A;;WD;;;BU)"},
		"folder-owned-by-a-user":   {"O:" + me + "D:PAI" + sddlAdmins, sddlAdminDir},
		"file-owned-by-a-user":     {sddlAdminDir, "O:" + me + "D:PAI" + sddlAdmins},
		"no-permission-list":       {sddlAdminDir, "O:BAG:BAD:NO_ACCESS_CONTROL"},
		"conditional-entry":        {sddlAdminDir, sddlAdminDir + `(XA;;FA;;;BU;(@User.x=="y"))`},
		"everyone-full-control":    {sddlAdminDir + "(A;OICI;FA;;;WD)", sddlAdminDir},
		"write-even-with-a-denial": {sddlAdminDir, sddlAdminDir + "(D;;0x2;;;BG)(A;;0x2;;;BU)"},
	} {
		t.Run(name, func(t *testing.T) {
			folder := makeDir(t, filepath.Join(base, name), sddlAdminDir)
			file := makeFile(t, filepath.Join(folder, "tool.exe"), c.file)
			setSecurity(t, folder, c.folder)
			requireRefused(t, file)
		})
	}
}

func TestTrustedExecutableRefusesMovableParent(t *testing.T) {
	base := programFilesDir(t)
	for name, entry := range map[string]string{
		"delete":          "(A;;SD;;;BU)",
		"delete-children": "(A;;0x40;;;BU)",
		"permissions":     "(A;;WD;;;BU)",
		"owner":           "(A;;WO;;;BU)",
	} {
		t.Run(name, func(t *testing.T) {
			above := makeDir(t, filepath.Join(base, name), sddlAdminDir)
			inner := makeDir(t, filepath.Join(above, "inner"), sddlAdminDir)
			file := makeFile(t, filepath.Join(inner, "tool.exe"), sddlAdminDir)
			setSecurity(t, above, sddlAdminDir+entry)
			requireRefused(t, file)
		})
	}
}

func TestTrustedExecutableLinks(t *testing.T) {
	base := programFilesDir(t)
	mine := "O:" + currentUser(t) + "D:PAI" + sddlAdmins
	real := makeDir(t, filepath.Join(base, "real"), sddlAdminDir)
	good := makeFile(t, filepath.Join(real, "tool.exe"), sddlAdminDir)
	open := makeDir(t, filepath.Join(base, "open"), sddlAdminDir+"(A;OICI;FA;;;BU)")
	makeFile(t, filepath.Join(open, "tool.exe"), sddlAdminDir)

	link := makeJunction(t, filepath.Join(base, "to-good"), real, sddlAdminDir)
	requireTrusted(t, filepath.Join(link, "tool.exe"), good)

	link = makeJunction(t, filepath.Join(base, "to-open"), open, sddlAdminDir)
	requireRefused(t, filepath.Join(link, "tool.exe"))

	// Whoever controls the link chooses the program, however safe that one is.
	link = makeJunction(t, filepath.Join(base, "owned-by-a-user"), real, mine)
	requireError(t, filepath.Join(link, "tool.exe"), ErrNotInspected)
	link = makeJunction(t, filepath.Join(base, "users-change-it"), real, sddlAdminDir+"(A;;0x100;;;BU)")
	requireError(t, filepath.Join(link, "tool.exe"), ErrNotInspected)
	link = makeJunction(t, filepath.Join(open, "below-an-open-folder"), real, sddlAdminDir)
	requireError(t, filepath.Join(link, "tool.exe"), ErrNotInspected)

	// The same holds for a link further up, with an ordinary folder below it.
	makeFile(t, filepath.Join(makeDir(t, filepath.Join(real, "sub"), sddlAdminDir), "tool.exe"), sddlAdminDir)
	link = makeJunction(t, filepath.Join(base, "above-good"), real, sddlAdminDir)
	requireTrusted(t, filepath.Join(link, "sub", "tool.exe"), filepath.Join(real, "sub", "tool.exe"))
	for name, entry := range map[string]string{"above-write": "(A;;0x2;;;BU)", "above-attributes": "(A;;0x100;;;BU)"} {
		link = makeJunction(t, filepath.Join(base, name), real, sddlAdminDir+entry)
		requireError(t, filepath.Join(link, "sub", "tool.exe"), ErrNotInspected)
	}

	// Links that lead to each other come to an end.
	one, two := filepath.Join(base, "one"), filepath.Join(base, "two")
	makeJunction(t, one, two, sddlAdminDir)
	makeJunction(t, two, one, sddlAdminDir)
	if exe, err := OpenTrustedExecutable(filepath.Join(one, "tool.exe")); err == nil {
		_ = exe.Close()
		t.Fatal("a circle of links must fail")
	}

	// A link to a file must lead to a program of the same name.
	other := makeFile(t, filepath.Join(real, "other.exe"), sddlAdminDir)
	files := makeDir(t, filepath.Join(base, "files"), sddlAdminDir)
	for name, target := range map[string]string{"tool.exe": good, "renamed.exe": other} {
		file := filepath.Join(files, name)
		if err := os.Symlink(target, file); err != nil {
			t.Fatal(err)
		}
		setLinkSecurity(t, file, sddlAdminDir)
	}
	exe, err := OpenTrustedExecutable(filepath.Join(files, "tool.exe"))
	if err != nil {
		t.Fatalf("a link to the same name must be accepted: %v", err)
	}
	if err := exe.Close(); err != nil {
		t.Fatal(err)
	}
	requireRefused(t, filepath.Join(files, "renamed.exe"))
	setLinkSecurity(t, filepath.Join(files, "tool.exe"), sddlAdminDir+"(A;;0x100;;;BU)")
	requireRefused(t, filepath.Join(files, "tool.exe"))
}

func unusedDrive(t *testing.T) string {
	t.Helper()
	for letter := 'Z'; letter > 'C'; letter-- {
		root := string(letter) + `:\`
		name, err := windows.UTF16PtrFromString(root)
		if err != nil {
			t.Fatal(err)
		}
		if windows.GetDriveType(name) == windows.DRIVE_NO_ROOT_DIR {
			return root + "tools"
		}
	}
	t.Fatal("every drive letter is in use")
	return ""
}

// lock opens path so that any other program that wants to open it has to wait
// until this test agrees, which it never does.
func lock(t *testing.T, path string, access, flags uint32) {
	t.Helper()
	const (
		requestBatchOplock = 0x90008 // FSCTL_REQUEST_BATCH_OPLOCK, for files
		requestOplock      = 0x90240 // FSCTL_REQUEST_OPLOCK, for folders too
	)
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, access, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED|flags, 0)
	if err != nil {
		t.Fatal(err)
	}
	overlapped := new(windows.Overlapped)
	if overlapped.HEvent, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		t.Fatal(err)
	}
	// REQUEST_OPLOCK_INPUT_BUFFER: version 1, its size, read and handle caching, "request".
	in := &struct {
		version, size uint16
		level, flags  uint32
	}{1, 12, 1 | 2, 1}
	out := new([24]byte)
	if flags&windows.FILE_FLAG_BACKUP_SEMANTICS == 0 {
		err = windows.DeviceIoControl(h, requestBatchOplock, nil, 0, nil, 0, nil, overlapped)
	} else {
		err = windows.DeviceIoControl(h, requestOplock, (*byte)(unsafe.Pointer(in)), 12, &out[0], uint32(len(out)), nil, overlapped)
	}
	if !errors.Is(err, windows.ERROR_IO_PENDING) {
		t.Fatalf("the lock was not granted: %v", err)
	}
	t.Cleanup(func() {
		_ = windows.CloseHandle(h) // ends the lock and completes the request
		_, _ = windows.WaitForSingleObject(overlapped.HEvent, 5000)
		_ = windows.CloseHandle(overlapped.HEvent)
		runtime.KeepAlive(overlapped)
		runtime.KeepAlive(in)
		runtime.KeepAlive(out)
	})
}

// A user can lock what they can read. Nothing here may wait for them.
func TestTrustedExecutableNeverWaitsForALock(t *testing.T) {
	base := programFilesDir(t)
	open := makeDir(t, filepath.Join(base, "open"), sddlAdminDir+"(A;OICI;FA;;;BU)")
	unprotected := makeFile(t, filepath.Join(open, "tool.exe"), sddlAdminDir)
	good := makeDir(t, filepath.Join(base, "good"), sddlAdminDir)
	installed := makeFile(t, filepath.Join(good, "tool.exe"), sddlAdminDir)
	inTheWay := makeFile(t, filepath.Join(base, "in-the-way"), sddlAdminDir)
	lock(t, unprotected, windows.GENERIC_READ, 0)
	lock(t, installed, windows.GENERIC_READ, 0)
	lock(t, inTheWay, windows.GENERIC_READ, 0)
	lock(t, open, windows.GENERIC_READ, windows.FILE_FLAG_BACKUP_SEMANTICS)
	// Here the tool itself is free and only its folder is locked.
	shut := makeDir(t, filepath.Join(base, "shut"), sddlAdminDir)
	makeFile(t, filepath.Join(shut, "tool.exe"), sddlAdminDir)
	lock(t, shut, windows.GENERIC_READ, windows.FILE_FLAG_BACKUP_SEMANTICS)

	type result struct{ unprotected, inTheWay, installed, shut error }
	done := make(chan result, 1)
	go func() {
		var r result
		_, r.unprotected = FindTrustedExecutable(open, "tool.exe")
		_, r.inTheWay = FindTrustedExecutable(inTheWay, "tool.exe")
		_, r.installed = FindTrustedExecutable(good, "tool.exe")
		_, r.shut = FindTrustedExecutable(shut, "tool.exe")
		done <- r
	}()
	select {
	case r := <-done:
		if !errors.Is(r.unprotected, ErrNotProtected) {
			t.Errorf("unprotected: got %v, want ErrNotProtected", r.unprotected)
		}
		if !errors.Is(r.inTheWay, fs.ErrNotExist) {
			t.Errorf("a file in place of the folder: got %v, want ErrNotExist", r.inTheWay)
		}
		for name, err := range map[string]error{"locked tool": r.installed, "locked folder": r.shut} {
			if err == nil || errors.Is(err, ErrNotProtected) || errors.Is(err, ErrNotInspected) || errors.Is(err, fs.ErrNotExist) {
				t.Errorf("%s: got %v, want an error that says it is busy", name, err)
			}
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still waiting for the lock")
	}
}

func TestTrustedFolder(t *testing.T) {
	base := programFilesDir(t)
	good := makeDir(t, filepath.Join(base, "good"), sddlAdminDir)
	link := makeJunction(t, filepath.Join(base, "link"), good, sddlAdminDir)
	for _, folder := range []string{good, link} {
		if got, err := TrustedFolder(folder); err != nil || !strings.EqualFold(got, good) {
			t.Errorf("%s: %q %v, want %q", folder, got, err, good)
		}
	}
	open := makeDir(t, filepath.Join(base, "open"), sddlAdminDir+"(A;;0x2;;;BU)")
	if _, err := TrustedFolder(open); !errors.Is(err, ErrNotProtected) {
		t.Errorf("got %v, want ErrNotProtected", err)
	}
}

func TestFindTrustedExecutable(t *testing.T) {
	base := programFilesDir(t)
	good := makeDir(t, filepath.Join(base, "good"), sddlAdminDir)
	makeFile(t, filepath.Join(good, "tool.exe"), sddlAdminDir)
	makeDir(t, filepath.Join(good, "folder.exe"), sddlAdminDir)
	open := makeDir(t, filepath.Join(base, "open"), sddlAdminDir+"(A;OICI;FA;;;BU)")
	unprotected := makeFile(t, filepath.Join(open, "tool.exe"), sddlAdminDir)
	link := makeJunction(t, filepath.Join(base, "link"), good, "O:"+currentUser(t)+"D:PAI"+sddlAdmins)

	// Nobody can open this file now. It must be refused all the same, which
	// shows that it was judged by its folder and never opened.
	name, err := windows.UTF16PtrFromString(unprotected)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(h) }()

	for _, tc := range []struct {
		folder, name string
		want         error
	}{
		{good, "tool.exe", nil},
		{good, "missing.exe", fs.ErrNotExist},
		{good, "folder.exe", fs.ErrNotExist},
		{filepath.Join(base, "missing"), "tool.exe", fs.ErrNotExist},
		{open, "tool.exe", ErrNotProtected},
		{open, "missing.exe", fs.ErrNotExist},
		{link, "tool.exe", ErrNotInspected},
		{link, "missing.exe", ErrNotInspected},
		{`\\localhost\C$\Windows`, "tool.exe", ErrNotInspected},
		{unusedDrive(t), "tool.exe", fs.ErrNotExist},
		{filepath.Join(good, "tool.exe"), "tool.exe", fs.ErrNotExist},
	} {
		path, err := FindTrustedExecutable(tc.folder, tc.name)
		if tc.want == nil {
			if err != nil || path != filepath.Join(tc.folder, tc.name) {
				t.Errorf("%s in %s: %q %v", tc.name, tc.folder, path, err)
			}
			continue
		}
		if !errors.Is(err, tc.want) {
			t.Errorf("%s in %s: got %v, want %v", tc.name, tc.folder, err, tc.want)
		}
	}
}

func TestTrustedExecutableRefusesOtherKindsOfPath(t *testing.T) {
	base := programFilesDir(t)
	requireRefused(t, "tool.exe")
	requireRefused(t, makeFile(t, filepath.Join(base, "tool.cmd"), sddlAdminDir))
	requireRefused(t, makeFile(t, filepath.Join(base, "tool.bat"), sddlAdminDir))

	// The administrative share leads to the same file, but over the network.
	good := makeFile(t, filepath.Join(base, "tool.exe"), sddlAdminDir)
	requireError(t, `\\localhost\`+strings.Replace(good, ":", "$", 1), ErrNotInspected)
}

func TestTrustedExecutableBusyOrMissingIsNotARefusal(t *testing.T) {
	base := programFilesDir(t)
	file := makeFile(t, filepath.Join(base, "tool.exe"), sddlAdminDir)
	writer, err := os.OpenFile(file, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = writer.Close() }()
	for _, path := range []string{file, filepath.Join(base, "missing.exe")} {
		exe, err := OpenTrustedExecutable(path)
		if err == nil {
			_ = exe.Close()
			t.Fatalf("%s must not open", path)
		}
		if errors.Is(err, ErrNotProtected) || errors.Is(err, ErrNotInspected) {
			t.Fatalf("%s: a read failure must not be called unprotected: %v", path, err)
		}
	}
}

func TestTrustedExecutableCannotChangeWhileHeld(t *testing.T) {
	base := programFilesDir(t)
	file := makeFile(t, filepath.Join(base, "tool.exe"), sddlAdminDir)
	other := makeFile(t, filepath.Join(base, "other.exe"), sddlAdminDir)
	exe, err := OpenTrustedExecutable(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("changed"), 0o644); err == nil {
		t.Error("the held file could be written")
	}
	if err := os.Rename(other, file); err == nil {
		t.Error("the held file could be replaced")
	}
	if err := os.Rename(file, file+".old"); err == nil {
		t.Error("the held file could be renamed")
	}
	if err := exe.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(other, file); err != nil {
		t.Fatalf("closing must release the file: %v", err)
	}
}

func TestCheckTrustedExecutableLooksAtNeighbours(t *testing.T) {
	loose := sddlAdminDir + "(A;;0x2;;;BU)"
	for name, add := range map[string]func(t *testing.T, base string){
		"library":  func(t *testing.T, base string) { makeFile(t, filepath.Join(base, "helper.dll"), loose) },
		"program":  func(t *testing.T, base string) { makeFile(t, filepath.Join(base, "helper.exe"), loose) },
		"manifest": func(t *testing.T, base string) { makeFile(t, filepath.Join(base, "tool.exe.manifest"), loose) },
		"settings": func(t *testing.T, base string) { makeFile(t, filepath.Join(base, "tool.exe.config"), loose) },
		"dangling link": func(t *testing.T, base string) {
			link := filepath.Join(base, "helper.dll")
			if err := os.Symlink(filepath.Join(base, "missing.dll"), link); err != nil {
				t.Fatal(err)
			}
			setLinkSecurity(t, link, sddlAdminDir)
		},
		"local": func(t *testing.T, base string) { makeDir(t, filepath.Join(base, "tool.exe.local"), loose) },
		"library elsewhere": func(t *testing.T, base string) {
			other := makeFile(t, filepath.Join(programFilesDir(t), "helper.dll"), sddlAdminDir)
			link := filepath.Join(base, "helper.dll")
			if err := os.Symlink(other, link); err != nil {
				t.Fatal(err)
			}
			setLinkSecurity(t, link, sddlAdminDir)
		},
	} {
		t.Run(name, func(t *testing.T) {
			base := programFilesDir(t)
			file := makeFile(t, filepath.Join(base, "tool.exe"), sddlAdminDir)
			makeFile(t, filepath.Join(base, "readme.txt"), loose)
			makeDir(t, filepath.Join(base, "logs"), loose)
			if err := CheckTrustedExecutable(file); err != nil {
				t.Fatalf("a loose text file or log folder does not matter: %v", err)
			}
			add(t, base)
			if err := CheckTrustedExecutable(file); !errors.Is(err, ErrNotProtected) {
				t.Fatalf("got %v, want ErrNotProtected", err)
			}
		})
	}
}

// The default permissions of the drive root must pass as a folder above, or
// no tool could ever be used. Everyone may delete the root as far as its
// permissions go on some data drives, and that has no effect.
func TestTrustedExecutableDriveRootIsAccepted(t *testing.T) {
	windowsDir, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := TrustedFolder(windowsDir); err != nil {
		t.Fatal(err)
	}
	if _, err := TrustedFolder(filepath.VolumeName(windowsDir) + `\`); !errors.Is(err, ErrNotProtected) {
		t.Fatalf("users may add to the drive root, so it is no place for a tool: %v", err)
	}
}
