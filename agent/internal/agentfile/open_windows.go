//go:build windows

package agentfile

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// trustedInstallerSID is NT SERVICE\TrustedInstaller.
const trustedInstallerSID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"

// openChecked opens path without following a reparse point at its final
// component, sharing it for reading only (no one can write, rename or delete
// it while it is open), and checks the folder that holds it and the opened
// handle (see openVerified).
func openChecked(path string) (*os.File, os.FileInfo, error) {
	h, err := openVerified(path, 0)
	if err != nil {
		return nil, nil, err
	}
	f := os.NewFile(uintptr(h), path)
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

// removeChecked deletes path through a handle that passed the same checks
// as openChecked, so the file removed is the file checked.
func removeChecked(path string) error {
	h, err := openVerified(path, windows.DELETE)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	deleteFile := byte(1) // FILE_DISPOSITION_INFO.DeleteFile
	if err := windows.SetFileInformationByHandle(h, windows.FileDispositionInfo, &deleteFile, 1); err != nil {
		return &os.PathError{Op: "remove", Path: path, Err: err}
	}
	return nil
}

// openVerified returns a handle to path when:
//
//   - the folder that holds it is a real folder (not a reparse point) owned
//     by the agent's account whose access list lets no other account add,
//     remove or rename its entries or change it (checkWriters);
//   - the file itself is not a folder, has one name, carries no reparse
//     point other than in-place compression (reparseKindAccepted), and has
//     an owner and an access list that pass the same rule.
//
// "The agent's account" is the user of this process's token (LocalSystem for
// the installed service), LocalSystem, BUILTIN\Administrators (the default
// owner of objects a LocalSystem or elevated process creates) or
// TrustedInstaller; a standard account can make none of these an owner
// without the restore privilege. Every check is made on the handle; extra
// adds access rights (DELETE for removal).
func openVerified(path string, extra uint32) (windows.Handle, error) {
	if err := checkFolder(filepath.Dir(path)); err != nil {
		return windows.InvalidHandle, err
	}
	access := uint32(windows.GENERIC_READ|windows.READ_CONTROL) | extra
	h, err := createFile(path, access, windows.FILE_SHARE_READ, windows.FILE_FLAG_OPEN_REPARSE_POINT)
	if err != nil {
		// A folder cannot be opened as a file: the open fails with an access
		// error. Tell it apart so a folder at the path is refused like any
		// other entry that is not the agent's file, while a genuine access
		// error stays a read failure.
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) && isFolder(path) {
			return windows.InvalidHandle, refuse(path, "a folder")
		}
		return windows.InvalidHandle, err
	}
	h, err = checkFile(path, h, access, extra == 0)
	if err != nil {
		return windows.InvalidHandle, err
	}
	return h, nil
}

func createFile(path string, access, share, flags uint32) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	h, err := windows.CreateFile(name, access, share, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return windows.InvalidHandle, &os.PathError{Op: "open", Path: path, Err: os.ErrNotExist}
		}
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return h, nil
}

// isFolder reports whether path is a folder, read on a handle opened for its
// attributes only, without following a reparse point.
func isFolder(path string) bool {
	h, err := createFile(path, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT)
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(h) }()
	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &data); err != nil {
		return false
	}
	return data.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
}

// checkFolder checks the folder that holds a file, on its own handle.
func checkFolder(dir string) error {
	h, err := createFile(dir, windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &data); err != nil {
		return &os.PathError{Op: "stat", Path: dir, Err: err}
	}
	if data.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return refuse(dir, "the folder holding the file is not a real folder")
	}
	sec, err := securityOf(h)
	if err != nil {
		return refuse(dir, "security unreadable: %v", err)
	}
	return checkWriters(dir, sec, agentAccount)
}

// checkFile checks an opened file and returns the handle to read it through,
// closing h on refusal. A file compressed in place is read through a second
// handle opened without FILE_FLAG_OPEN_REPARSE_POINT, so the operating system
// returns its bytes; the first handle shares reading only, so the name cannot
// change in between, and the second must name the same file.
func checkFile(path string, h windows.Handle, access uint32, readThrough bool) (windows.Handle, error) {
	fail := func(err error) (windows.Handle, error) {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, err
	}
	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &data); err != nil {
		return fail(&os.PathError{Op: "stat", Path: path, Err: err})
	}
	if data.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return fail(refuse(path, "a folder"))
	}
	if data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		var tag struct{ FileAttributes, ReparseTag uint32 } // FILE_ATTRIBUTE_TAG_INFO
		if err := windows.GetFileInformationByHandleEx(h, windows.FileAttributeTagInfo, (*byte)(unsafe.Pointer(&tag)), uint32(unsafe.Sizeof(tag))); err != nil {
			return fail(refuse(path, "reparse kind unreadable: %v", err))
		}
		if err := reparseKindAccepted(path, tag.ReparseTag); err != nil {
			return fail(err)
		}
		if readThrough {
			h2, err := createFile(path, access, windows.FILE_SHARE_READ, 0)
			if err != nil {
				return fail(err)
			}
			var again windows.ByHandleFileInformation
			if err := windows.GetFileInformationByHandle(h2, &again); err != nil || again.VolumeSerialNumber != data.VolumeSerialNumber || again.FileIndexHigh != data.FileIndexHigh || again.FileIndexLow != data.FileIndexLow {
				_ = windows.CloseHandle(h2)
				return fail(refuse(path, "changed while it was opened"))
			}
			_ = windows.CloseHandle(h)
			h, data = h2, again
		}
	}
	if data.NumberOfLinks != 1 {
		return fail(refuse(path, "has %d names", data.NumberOfLinks))
	}
	sec, err := securityOf(h)
	if err != nil {
		return fail(refuse(path, "security unreadable: %v", err))
	}
	if err := checkWriters(path, sec, agentAccount); err != nil {
		return fail(err)
	}
	return h, nil
}

// securityOf reads the owner and access list from a handle.
func securityOf(h windows.Handle) (securityInfo, error) {
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return securityInfo{}, err
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return securityInfo{}, errors.New("no owner")
	}
	sec := securityInfo{Owner: owner.String()}
	dacl, _, err := sd.DACL()
	if err != nil {
		if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
			return sec, nil // no access list: DACLPresent stays false
		}
		return securityInfo{}, err
	}
	if dacl == nil {
		return sec, nil // a NULL access list grants everyone full access
	}
	sec.DACLPresent = true
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return securityInfo{}, err
		}
		e := aclEntry{Type: ace.Header.AceType, Flags: ace.Header.AceFlags, Mask: uint32(ace.Mask)}
		if e.Type == aceAllowed || e.Type == aceDenied {
			e.SID = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		sec.Entries = append(sec.Entries, e)
	}
	return sec, nil
}

var (
	tokenUserOnce sync.Once
	tokenUserSID  string
)

// agentAccount reports whether sid is the agent's own account (see
// openVerified).
func agentAccount(sid string) bool {
	tokenUserOnce.Do(func() {
		if user, err := windows.GetCurrentProcessToken().GetTokenUser(); err == nil {
			tokenUserSID = user.User.Sid.String()
		}
	})
	switch sid {
	case "":
		return false
	case tokenUserSID, "S-1-5-18", "S-1-5-32-544", trustedInstallerSID:
		return true
	}
	return false
}
