//go:build windows

package helper

import (
	"errors"
	"fmt"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	shareAll = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE

	// closedFolderSDDL: SYSTEM and Administrators only, nothing inherited from
	// the folder above.
	closedFolderSDDL = `O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`

	// userFolderACEs is what the session's user gets on top, from what Assist
	// does in the folder (apps/helper/src-tauri/src/lib.rs, write_status_file):
	// it reads helper_config.yaml, and writes helper_status.yaml as a new temp
	// file renamed into place.
	//
	//   - On the folder: read, traverse and add files (0x2). Not delete-child,
	//     so the user cannot remove or replace the config; not add-subfolder;
	//     not delete or change permissions.
	//   - Inherited by files only: read, write and delete, so the user can
	//     rewrite and rename the files Assist creates. The config never inherits
	//     it: configFileSDDL is protected and in place from its creation.
	userFolderACEs = `(A;;0x1200ab;;;%[1]s)(A;OIIO;0x13019f;;;%[1]s)`

	configFileSDDL    = `D:P(A;;FA;;;SY)(A;;FA;;;BA)`
	configReaderACE   = `(A;;FR;;;%s)`
	sessionConfigName = "helper_config.yaml"
)

var errNotUserAccount = errors.New("not a user account SID")

type windowsSessionACL struct{}

func newSessionFolderACL() sessionFolderACL { return windowsSessionACL{} }

// userSID identifies the user whose token Assist is launched with
// (sessionbroker.AcquireInteractiveUserToken). It first asks that function's
// first source directly, which on most machines saves building an environment
// block on every heartbeat.
func (windowsSessionACL) userSID(sessionKey string) (string, error) {
	if sid := sessionUserSID(sessionKey); sid != "" {
		return sid, nil
	}
	id, err := strconv.ParseUint(sessionKey, 10, 32)
	if err != nil || id == 0 {
		return "", fmt.Errorf("no user session %q", sessionKey)
	}
	token, env, _, err := sessionbroker.AcquireInteractiveUserToken(uint32(id))
	if err != nil {
		return "", err
	}
	defer func() { _ = token.Close() }()
	if env != nil {
		defer func() { _ = windows.DestroyEnvironmentBlock(env) }()
	}
	user, err := token.GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("read token user: %w", err)
	}
	return user.User.Sid.String(), nil
}

// prepare leaves the folder closed, and not open to sid yet, unless it is
// already open to exactly sid with a config in it. The user may then add files
// only while the folder holds a config they cannot remove; an empty folder a
// user can add files to could be turned into a link.
func (windowsSessionACL) prepare(dir, sid string) error {
	h, err := openSessionFolder(dir)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()

	if sid != "" {
		want, err := openFolderSDDL(sid)
		if err != nil {
			return err
		}
		// An unreadable access list counts as a wrong one: it is replaced.
		if open, err := hasFolderSecurity(h, want); err == nil && open {
			if fi, err := os.Lstat(filepath.Join(dir, sessionConfigName)); err == nil && fi.Mode().IsRegular() {
				return nil
			}
		}
	}
	if err := setFolderSecurity(h, closedFolderSDDL); err != nil {
		return err
	}
	if sid == "" {
		return nil
	}
	return removeLeftovers(dir)
}

func (windowsSessionACL) grant(dir, sid string) error {
	want, err := openFolderSDDL(sid)
	if err != nil {
		return err
	}
	h, err := openSessionFolder(dir)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	if same, err := hasFolderSecurity(h, want); err != nil || same {
		return err
	}
	return setFolderSecurity(h, want)
}

// removeLeftovers deletes everything but the config from a folder about to be
// opened to a new user: an earlier user still owns the files they created, and
// with that the right to change their permissions.
func removeLeftovers(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if strings.EqualFold(e.Name(), sessionConfigName) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// createConfigTemp creates the config's temp file with its final access list
// from the first moment, so the user never holds a writable handle to it. The
// rename keeps the list. readerSID gets read only; "" adds nobody.
func createConfigTemp(dir, readerSID string) (*os.File, error) {
	sddl := configFileSDDL
	if readerSID != "" {
		if !isUserAccountSID(readerSID) {
			return nil, errNotUserAccount
		}
		sddl += fmt.Sprintf(configReaderACE, readerSID)
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("parse config access list: %w", err)
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	for range 100 {
		name := filepath.Join(dir, strings.Replace(helperConfigTempPattern, "*", strconv.FormatUint(rand.Uint64(), 10), 1))
		name16, err := windows.UTF16PtrFromString(name)
		if err != nil {
			return nil, err
		}
		h, err := windows.CreateFile(name16, windows.GENERIC_READ|windows.GENERIC_WRITE,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, &sa, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_NORMAL, 0)
		if errors.Is(err, windows.ERROR_FILE_EXISTS) {
			continue
		}
		if err != nil {
			return nil, &os.PathError{Op: "create", Path: name, Err: err}
		}
		return os.NewFile(uintptr(h), name), nil
	}
	return nil, &os.PathError{Op: "create", Path: filepath.Join(dir, helperConfigTempPattern), Err: fs.ErrExist}
}

// configReaderSID returns the user dir is open to, or "" when dir does not carry
// exactly the access list grant applies. It lets a rewrite outside the
// heartbeat (ClearBranding) keep the config readable.
func configReaderSID(dir string) (string, error) {
	h, err := openSessionFolder(dir)
	if err != nil {
		return "", err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	sec, err := securityOf(h)
	if err != nil {
		return "", err
	}
	for _, e := range sec.entries {
		if !isUserAccountSID(e.sid) {
			continue
		}
		want, err := openFolderSDDL(e.sid)
		if err != nil {
			return "", err
		}
		if same, err := hasFolderSecurity(h, want); err != nil || !same {
			return "", err
		}
		return e.sid, nil
	}
	return "", nil
}

func openFolderSDDL(sid string) (string, error) {
	if !isUserAccountSID(sid) {
		return "", errNotUserAccount
	}
	return closedFolderSDDL + fmt.Sprintf(userFolderACEs, sid), nil
}

// openSessionFolder opens dir itself, refusing a link or a file in its place.
// Everything after it works on the handle.
func openSessionFolder(dir string) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return windows.InvalidHandle, err
	}
	h, err := windows.CreateFile(name,
		windows.FILE_LIST_DIRECTORY|windows.FILE_TRAVERSE|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL|windows.WRITE_DAC|windows.WRITE_OWNER,
		shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: dir, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, &os.PathError{Op: "stat", Path: dir, Err: err}
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: dir, Err: errors.New("not a real folder")}
	}
	return h, nil
}

type aclEntry struct {
	kind, flags uint8
	mask        uint32
	sid         string
}

type folderSecurity struct {
	owner     string
	protected bool
	entries   []aclEntry
}

func securityOf(h windows.Handle) (folderSecurity, error) {
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return folderSecurity{}, fmt.Errorf("read folder security: %w", err)
	}
	return describeSecurity(sd)
}

func describeSecurity(sd *windows.SECURITY_DESCRIPTOR) (folderSecurity, error) {
	var sec folderSecurity
	owner, _, err := sd.Owner()
	if err != nil {
		return sec, fmt.Errorf("read folder owner: %w", err)
	}
	if owner != nil {
		sec.owner = owner.String()
	}
	control, _, err := sd.Control()
	if err != nil {
		return sec, fmt.Errorf("read folder security control: %w", err)
	}
	sec.protected = control&windows.SE_DACL_PROTECTED != 0
	dacl, _, err := sd.DACL()
	if err != nil {
		return sec, fmt.Errorf("read folder access list: %w", err)
	}
	if dacl == nil {
		return sec, errors.New("folder has no access list")
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return sec, fmt.Errorf("read folder access entry: %w", err)
		}
		e := aclEntry{kind: ace.Header.AceType, flags: ace.Header.AceFlags, mask: uint32(ace.Mask)}
		// Other entry types keep the SID elsewhere; "" never matches ours.
		if e.kind == windows.ACCESS_ALLOWED_ACE_TYPE || e.kind == windows.ACCESS_DENIED_ACE_TYPE {
			e.sid = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		sec.entries = append(sec.entries, e)
	}
	return sec, nil
}

// hasFolderSecurity reports whether the folder already carries exactly sddl's
// owner and protected access list.
func hasFolderSecurity(h windows.Handle, sddl string) (bool, error) {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return false, fmt.Errorf("parse folder access list: %w", err)
	}
	want, err := describeSecurity(sd)
	if err != nil {
		return false, err
	}
	got, err := securityOf(h)
	if err != nil {
		return false, err
	}
	return got.owner == want.owner && got.protected == want.protected && slices.Equal(got.entries, want.entries), nil
}

// setFolderSecurity replaces the folder's owner and access list, and reads them
// back. The owner is set too because an owner can always change the list back.
//
// SetKernelObjectSecurity changes this one object. SetSecurityInfo would also
// rewrite the entries inside, which may still be an earlier user's. Nothing
// here needs that: the config carries its own list, and every other file is
// either created later or removed.
func setFolderSecurity(h windows.Handle, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("parse folder access list: %w", err)
	}
	if err := windows.SetKernelObjectSecurity(h,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		sd); err != nil {
		return fmt.Errorf("set folder owner and access list: %w", err)
	}
	same, err := hasFolderSecurity(h, sddl)
	if err != nil {
		return err
	}
	if !same {
		return errors.New("folder access list is not the one just set")
	}
	return nil
}
