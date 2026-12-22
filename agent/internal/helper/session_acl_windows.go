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
	"time"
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
	//     not delete or change permissions; not write attributes or extended
	//     attributes. Adding files is the same right as writing data, so it also
	//     lets the user attach named streams to the folder: see replaceFolder.
	//   - Inherited by files only: read, write and delete, so the user can
	//     rewrite and rename the files Assist creates. The config never inherits
	//     it: configFileSDDL is protected and in place from its creation, and
	//     grantConfigReader adds read only.
	userFolderACEs = `(A;;0x1200ab;;;%[1]s)(A;OIIO;0x13019f;;;%[1]s)`

	configFileSDDL    = `D:P(A;;FA;;;SY)(A;;FA;;;BA)`
	configReaderACE   = `(A;;FR;;;%s)`
	sessionConfigName = "helper_config.yaml"

	// retiredSuffix names a session folder on its way out, next to the new one.
	// It is never a session key, so a process is never matched to it.
	retiredSuffix = ".old"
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

// prepare leaves a new folder in place, closed and not open to sid yet, unless
// the folder is already open to exactly sid with a config in it. The user may
// then add files only while the folder holds a config they cannot remove; an
// empty folder a user can add files to could be turned into a link.
func (windowsSessionACL) prepare(dir, sid string) error {
	ready, err := closeUnlessOpenTo(dir, sid)
	if err != nil || ready {
		return err
	}
	return replaceFolder(dir)
}

// closeUnlessOpenTo reports whether the folder is open to exactly sid and holds
// a config. If not, it closes the folder to everyone but SYSTEM and
// Administrators. It keeps no handle, which would stand in the way of
// replaceFolder.
func closeUnlessOpenTo(dir, sid string) (ready bool, err error) {
	h, err := openSessionFolder(dir)
	if err != nil {
		return false, err
	}
	defer func() { _ = windows.CloseHandle(h) }()

	if sid != "" {
		want, err := openFolderSDDL(sid)
		if err != nil {
			return false, err
		}
		// An unreadable access list counts as a wrong one: it is replaced.
		if open, err := hasSecurity(h, want); err == nil && open {
			if fi, err := os.Lstat(filepath.Join(dir, sessionConfigName)); err == nil && fi.Mode().IsRegular() {
				return true, nil
			}
		}
	}
	return false, setSecurity(h, closedFolderSDDL)
}

// replaceFolder puts a new, closed folder with the same config in place of the
// closed folder at dir, and deletes the old one with everything an earlier user
// left: files, which they still own, and named streams on the folder itself,
// which no directory listing shows. It also cuts off any handle to the old
// folder that is still open.
//
// The old folder is moved away whole. Emptying it in place first would let such
// a handle turn it into a link. The config is copied by content, because the
// agent stores the branding nowhere else; an agent killed between the two
// folders loses it until the server's next heartbeat answer. On failure the old
// folder is put back, closed, and the next write tries again. No one is granted
// access until the old folder is gone.
func replaceFolder(dir string) error {
	retired := dir + retiredSuffix
	if err := os.RemoveAll(retired); err != nil {
		return fmt.Errorf("remove retired folder: %w", err)
	}
	config, err := readUntrustedFile(filepath.Join(dir, sessionConfigName))
	hasConfig := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("read config: %w", err)
	}
	if hasConfig {
		// A folder with an open file in it cannot be moved, but the file can be
		// deleted if its holder allows that.
		if err := removeLeftovers(dir); err != nil {
			return err
		}
	}
	if err := moveFolder(dir, retired); err != nil {
		return fmt.Errorf("retire folder: %w", err)
	}
	err = createClosedFolder(dir)
	if err == nil && hasConfig {
		err = replaceHelperConfig(filepath.Join(dir, sessionConfigName), config, 0o600)
	}
	if err != nil {
		return errors.Join(err, os.RemoveAll(dir), moveFolder(retired, dir))
	}
	if err := os.RemoveAll(retired); err != nil {
		return fmt.Errorf("remove retired folder: %w", err)
	}
	return nil
}

// moveFolder renames a folder. One open file in it is enough to refuse that, so
// it waits up to a second for a scanner to let go.
func moveFolder(from, to string) error {
	const tries = 20
	for try := 1; ; try++ {
		err := os.Rename(from, to)
		if err == nil || try == tries ||
			!errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			return err
		}
		time.Sleep(busyWait)
	}
}

// createClosedFolder creates dir with its closed access list from the first
// moment. One that already exists was made by writeSessionConfig while
// replaceFolder was running late. Only SYSTEM and Administrators can add to the
// folder above, whose access list it inherited; it gets its own here.
func createClosedFolder(dir string) error {
	sd, err := windows.SecurityDescriptorFromString(closedFolderSDDL)
	if err != nil {
		return fmt.Errorf("parse access list: %w", err)
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	if err := windows.CreateDirectory(name, &sa); err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return &os.PathError{Op: "mkdir", Path: dir, Err: err}
	}
	_, err = closeUnlessOpenTo(dir, "")
	return err
}

func (windowsSessionACL) grant(dir, sid string) error {
	want, err := openFolderSDDL(sid)
	if err != nil {
		return err
	}
	if err := grantConfigReader(filepath.Join(dir, sessionConfigName), sid); err != nil {
		return err
	}
	h, err := openSessionFolder(dir)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	if same, err := hasSecurity(h, want); err != nil || same {
		return err
	}
	return setSecurity(h, want)
}

// grantConfigReader lets sid read a config replaceHelperConfig has just put in
// place. Until it returns, the user cannot read the new file: a few calls on a
// local file after the rename. An Assist that reloads in that moment shows its
// defaults until its next reload a minute later, or until the restart that
// follows every settings change.
func grantConfigReader(path, sid string) error {
	if !isUserAccountSID(sid) {
		return errNotUserAccount
	}
	h, err := openForSecurity(path, false)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	return setSecurity(h, configFileSDDL+fmt.Sprintf(configReaderACE, sid))
}

// removeLeftovers deletes every file but the config from a closed folder.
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

// createConfigTemp creates the config's temp file, closed from the first moment
// to everyone but SYSTEM and Administrators. The rename keeps its access list.
func createConfigTemp(dir string) (*os.File, error) {
	sd, err := windows.SecurityDescriptorFromString(configFileSDDL)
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
		if same, err := hasSecurity(h, want); err != nil || !same {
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

func openSessionFolder(dir string) (windows.Handle, error) { return openForSecurity(dir, true) }

// openForSecurity opens the folder or file at path itself to read and change
// its security, refusing a link or the other kind in its place. Everything
// after it works on the handle.
func openForSecurity(path string, folder bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return windows.InvalidHandle, err
	}
	h, err := windows.CreateFile(name,
		windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL|windows.WRITE_DAC|windows.WRITE_OWNER,
		shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: path, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, &os.PathError{Op: "stat", Path: path, Err: err}
	}
	isFolder := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if isFolder != folder || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return windows.InvalidHandle, &os.PathError{Op: "open", Path: path, Err: errors.New("a link or not the expected kind")}
	}
	return h, nil
}

type aclEntry struct {
	kind, flags uint8
	mask        uint32
	sid         string
}

type objectSecurity struct {
	owner     string
	protected bool
	entries   []aclEntry
}

func securityOf(h windows.Handle) (objectSecurity, error) {
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return objectSecurity{}, fmt.Errorf("read security: %w", err)
	}
	return describeSecurity(sd)
}

func describeSecurity(sd *windows.SECURITY_DESCRIPTOR) (objectSecurity, error) {
	var sec objectSecurity
	owner, _, err := sd.Owner()
	if err != nil {
		return sec, fmt.Errorf("read owner: %w", err)
	}
	if owner != nil {
		sec.owner = owner.String()
	}
	control, _, err := sd.Control()
	if err != nil {
		return sec, fmt.Errorf("read security control: %w", err)
	}
	sec.protected = control&windows.SE_DACL_PROTECTED != 0
	dacl, _, err := sd.DACL()
	if err != nil {
		return sec, fmt.Errorf("read access list: %w", err)
	}
	if dacl == nil {
		return sec, errors.New("no access list")
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return sec, fmt.Errorf("read access entry: %w", err)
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

// hasSecurity reports whether h already carries exactly sddl's protected access
// list, and its owner when sddl names one.
func hasSecurity(h windows.Handle, sddl string) (bool, error) {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return false, fmt.Errorf("parse access list: %w", err)
	}
	want, err := describeSecurity(sd)
	if err != nil {
		return false, err
	}
	got, err := securityOf(h)
	if err != nil {
		return false, err
	}
	return (want.owner == "" || got.owner == want.owner) && got.protected == want.protected && slices.Equal(got.entries, want.entries), nil
}

// setSecurity replaces the access list of h, and its owner when sddl names one,
// and reads them back. Folders name one because an owner can always change the
// list back; the config needs none, as the agent creates it.
//
// SetKernelObjectSecurity changes this one object. SetSecurityInfo would also
// rewrite the entries inside a folder, which may still be an earlier user's.
// Nothing here needs that: the config carries its own list, and every other
// file is either created later or removed.
func setSecurity(h windows.Handle, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("parse access list: %w", err)
	}
	info := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION)
	if owner, _, err := sd.Owner(); err == nil && owner != nil {
		info |= windows.OWNER_SECURITY_INFORMATION
	}
	if err := windows.SetKernelObjectSecurity(h, info, sd); err != nil {
		return fmt.Errorf("set access list: %w", err)
	}
	same, err := hasSecurity(h, sddl)
	if err != nil {
		return err
	}
	if !same {
		return errors.New("access list is not the one just set")
	}
	return nil
}
