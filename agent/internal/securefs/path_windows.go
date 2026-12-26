//go:build windows

package securefs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows has no openat(2) in the Win32 surface, but NtCreateFile does: an
// OBJECT_ATTRIBUTES with RootDirectory set to an already-open directory handle
// resolves ObjectName RELATIVE to that handle, with no re-resolution from the
// volume root. That makes the same boundary the unix implementation gets from
// openat/O_NOFOLLOW available here:
//
//   - the walk opens one component at a time, each relative to the previous
//     component's handle, with FILE_OPEN_REPARSE_POINT, and rejects anything
//     carrying FILE_ATTRIBUTE_REPARSE_POINT. NTFS redirection can only happen
//     through a reparse point (symlink, junction, mount point) and there are no
//     directory hard links, so a walk that refuses every reparse point cannot be
//     redirected out of the intended tree;
//   - EVERY component handle stays open until the operation completes, and none
//     of them is shared for delete (no FILE_SHARE_DELETE). A pinned component
//     therefore cannot be renamed or removed out from under the operation, so
//     the rmdir+"mklink /J" race fails closed instead of being won;
//   - the temporary file is created relative to the pinned parent handle
//     (FILE_CREATE — the exclusive create) and published with
//     SetFileInformationByHandle(FileRenameInfo) whose RootDirectory is that
//     same pinned parent handle and whose ReplaceIfExists is TRUE. No path
//     string reaches the kernel after the walk, and the destination is NEVER
//     removed first, so there is no window in which the caller's data is gone.
//     A destination that is itself a link is replaced by NAME rather than
//     written through, exactly like renameat on unix.
//
// Only the volume root ("C:\") is opened by path, which cannot be a reparse
// point.
const (
	// Directory and file handles held across an operation are deliberately NOT
	// shared for delete: that is what pins the component.
	shareNoDelete = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE

	// FILE handles (the temporary, and a destination being inspected) DO share
	// delete. Only directories are pinned against rename/delete; a data file
	// must remain replaceable, exactly as it is on unix, or two restores
	// publishing to the same destination deadlock each other: the winner keeps
	// its handle open until installFile returns, and a sibling's rename onto
	// that name then fails with a sharing violation. This does not widen the
	// boundary — the temporary's name is random and the file itself is pinned
	// by handle.
	shareFile = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE

	// FileRenameInformationEx, the NT information class that takes flags rather
	// than a bare BOOLEAN. x/sys/windows does not export it. Windows 10 RS1 /
	// Server 2016 and later; older kernels answer STATUS_INVALID_INFO_CLASS and
	// we fall back to class 10.
	fileRenameInformationEx = 65

	ntDirOptions  = windows.FILE_DIRECTORY_FILE | windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT
	ntFileOptions = windows.FILE_NON_DIRECTORY_FILE | windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT

	// privateDirSDDLPrefix restricts a staging directory to SYSTEM and the
	// local Administrators group. "PAI" makes the DACL protected: inheritance
	// from the parent (typically C:\Windows\Temp or %TEMP%, which grant rights
	// far more broadly) is disabled, so no inherited ACE can widen access.
	privateDirSDDLPrefix = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
)

// fileBasicInfo mirrors FILE_BASIC_INFO: four LARGE_INTEGERs then a DWORD,
// padded to an 8-byte multiple, which is exactly what Go lays out here. A zero
// timestamp means "leave unchanged".
type fileBasicInfo struct {
	CreationTime   int64
	LastAccessTime int64
	LastWriteTime  int64
	ChangeTime     int64
	FileAttributes uint32
	_              uint32
}

// dirChain is a pinned path: one open handle per component, volume root first,
// target directory last. Every handle stays open for the life of the chain, so
// no component can be renamed or deleted while the operation runs.
type dirChain struct {
	handles []windows.Handle
}

func (c *dirChain) leaf() windows.Handle { return c.handles[len(c.handles)-1] }

func (c *dirChain) close() {
	for i := len(c.handles) - 1; i >= 0; i-- {
		_ = windows.CloseHandle(c.handles[i])
	}
	c.handles = nil
}

// absentError marks a not-found status as fs.ErrNotExist while keeping the
// status itself. The walk opens through NtCreateFile, and windows.NTStatus has
// no Is method, so without this a missing file satisfies errors.Is only on the
// Unix walk, where the same miss is an ENOENT.
type absentError struct{ error }

func (e absentError) Unwrap() []error { return []error{e.error, fs.ErrNotExist} }

func reportAbsence(err error) error {
	if isNotFound(err) {
		return absentError{err}
	}
	return err
}

// openRelativeComponent is the openat equivalent: name is resolved relative to
// parent, never from the volume root.
//
// name is one component. It is validated here too, at the last step before
// the kernel sees it, so no caller can reach a stream or a normalised alias.
func openRelativeComponent(parent windows.Handle, name string, access uint32, share uint32, disposition uint32, options uint32, sa *windows.SecurityAttributes) (windows.Handle, error) {
	if err := validWindowsComponent(name); err != nil {
		return windows.InvalidHandle, err
	}
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return windows.InvalidHandle, err
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		RootDirectory: parent,
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE,
	}
	if sa != nil {
		oa.SecurityDescriptor = sa.SecurityDescriptor
	}
	oa.Length = uint32(unsafe.Sizeof(*oa))
	var handle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	if err := windows.NtCreateFile(&handle, access|windows.SYNCHRONIZE, oa, &iosb, nil,
		windows.FILE_ATTRIBUTE_NORMAL, share, disposition, options, 0, 0); err != nil {
		return windows.InvalidHandle, reportAbsence(err)
	}
	return handle, nil
}

func rejectReparseOrNonDir(handle windows.Handle, name string) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("refusing to write through path component %q: it is a reparse point (a symlink, junction or mount point)", name)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return fmt.Errorf("path component is not a directory: %q", name)
	}
	return nil
}

// splitWindowsComponents splits rest on the separator and refuses any
// component that is not creatable under its literal name
// (validWindowsComponent). The volume of an absolute path is never part of
// rest: callers strip it first.
func splitWindowsComponents(rest string) ([]string, error) {
	var out []string
	for _, component := range strings.Split(rest, string(filepath.Separator)) {
		if component == "" || component == "." {
			continue
		}
		if err := validWindowsComponent(component); err != nil {
			return nil, err
		}
		out = append(out, component)
	}
	return out, nil
}

// openVerifiedDir walks path one component at a time, each relative to the
// previous component's handle, and returns the whole pinned chain. finalSA,
// when non-nil, is applied only to the LAST component if this call creates it:
// intermediate parents keep their inherited descriptor so an agent-data tree
// stays usable, while the staging directory itself is locked down.
func openVerifiedDir(path string, create bool, finalSA *windows.SecurityAttributes, finalAccess uint32) (*dirChain, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("directory must be absolute: %q", path)
	}
	path = filepath.Clean(path)
	volume := filepath.VolumeName(path)
	if volume == "" {
		return nil, fmt.Errorf("directory must name a volume: %q", path)
	}
	components, err := splitWindowsComponents(strings.Trim(path[len(volume):], `\/`))
	if err != nil {
		return nil, fmt.Errorf("directory %q: %w", path, err)
	}
	// The volume root is the one component that must be opened by path. It
	// cannot be a reparse point. When the path is the volume root itself (for
	// example a bare UNC share), the root handle is the leaf: it gets
	// READ_CONTROL so its owner and access list can be checked, and nothing
	// more. A caller asking for further access to a volume root (WRITE_DAC to
	// make it private, say) is refused rather than handed a handle that could
	// rewrite a whole drive's or share's security.
	rootAccess := uint32(windows.FILE_READ_ATTRIBUTES | windows.FILE_LIST_DIRECTORY)
	if len(components) == 0 {
		if finalAccess&^windows.READ_CONTROL != 0 {
			return nil, fmt.Errorf("refusing to open volume root %q for modification", volume)
		}
		rootAccess |= windows.READ_CONTROL
	}
	rootWide, err := windows.UTF16PtrFromString(volume + string(filepath.Separator))
	if err != nil {
		return nil, err
	}
	root, err := windows.CreateFile(rootWide, rootAccess,
		shareNoDelete|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, fmt.Errorf("open volume root %q: %w", volume, err)
	}
	chain := &dirChain{handles: []windows.Handle{root}}
	for i, component := range components {
		if component == ".." {
			chain.close()
			return nil, fmt.Errorf("path component escapes the target directory: %q", path)
		}
		access := uint32(windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE)
		var sa *windows.SecurityAttributes
		if i == len(components)-1 {
			access |= finalAccess
			sa = finalSA
		}
		disposition := uint32(windows.FILE_OPEN)
		if create {
			disposition = windows.FILE_OPEN_IF
		}
		handle, err := openRelativeComponent(chain.leaf(), component, access, shareNoDelete, disposition, ntDirOptions, sa)
		if err != nil {
			chain.close()
			return nil, fmt.Errorf("open path component %q: %w", component, err)
		}
		chain.handles = append(chain.handles, handle)
		if err := rejectReparseOrNonDir(handle, component); err != nil {
			chain.close()
			return nil, err
		}
	}
	return chain, nil
}

// PrivateDirSecurityAttributes builds SECURITY_ATTRIBUTES carrying an explicit,
// protected DACL granting full control to SYSTEM, the local Administrators
// group and — when the agent runs as neither — the account the agent process
// actually runs under. Exported so the executor can create its per-script
// staging directory with the same descriptor.
func PrivateDirSecurityAttributes() (*windows.SecurityAttributes, error) {
	sddl := privateDirSDDLPrefix
	if own, err := ownAccountSID(); err == nil && own != "" && own != "S-1-5-18" {
		sddl += "(A;OICI;FA;;;" + own + ")"
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("build private directory security descriptor: %w", err)
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	return sa, nil
}

func ownAccountSID() (string, error) {
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &token); err != nil {
		return "", err
	}
	defer func() { _ = token.Close() }()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String(), nil
}

// VerifyPrivateDirHandle confirms, from the handle alone, that the directory is
// a real directory (not a reparse point), is owned by SYSTEM, Administrators or
// the agent's own account, and carries a protected DACL so nothing is
// inherited. Exported for the executor's script staging directory.
func VerifyPrivateDirHandle(handle windows.Handle) error {
	if err := verifyPrivateDirOwner(handle); err != nil {
		return err
	}
	return verifyPrivateDirDACLProtected(handle)
}

// verifyPrivateDirOwner is the half that must NEVER be repaired away: adopting
// a directory another local identity owns is the whole finding.
func verifyPrivateDirOwner(handle windows.Handle) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return fmt.Errorf("inspect private directory: %w", err)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return errors.New("private staging path is not a directory")
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("private staging path is a reparse point")
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read private directory owner: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("read private directory owner: %w", err)
	}
	if owner == nil {
		return errors.New("private staging directory has no owner")
	}
	if owner.IsWellKnown(windows.WinLocalSystemSid) || owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return nil
	}
	if own, err := ownAccountSID(); err == nil && own == owner.String() {
		return nil
	}
	return fmt.Errorf("private staging directory is owned by %s", owner.String())
}

func verifyPrivateDirDACLProtected(handle windows.Handle) error {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read private directory security descriptor: %w", err)
	}
	control, _, err := sd.Control()
	if err != nil {
		return fmt.Errorf("read private directory control flags: %w", err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		return errors.New("private staging directory DACL is not protected against inheritance")
	}
	return nil
}

// applyPrivateDACL replaces the directory's DACL with the explicit restrictive
// one and clears inheritance, through the pinned handle. It is applied
// UNCONDITIONALLY for a private directory — symmetric with the unix side's
// unconditional Fchmod — because "protected" only means "not inheriting": a
// pre-existing directory could carry a protected DACL that still grants
// Everyone full control. The owner is deliberately left alone: changing it
// needs SeRestorePrivilege, and a foreign owner is rejected before we get here.
func applyPrivateDACL(handle windows.Handle) error {
	sa, err := PrivateDirSecurityAttributes()
	if err != nil {
		return err
	}
	dacl, _, err := sa.SecurityDescriptor.DACL()
	if err != nil {
		return fmt.Errorf("read protected DACL: %w", err)
	}
	if err := windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("apply protected DACL: %w", err)
	}
	return nil
}

// VerifyPrivateDir opens path without following a reparse point and applies
// VerifyPrivateDirHandle to the resulting handle. Callers use it right after an
// exclusive CreateDirectory to confirm the directory they just created really
// is a locked-down directory before anything privileged is written into it.
func VerifyPrivateDir(path string) error {
	chain, err := openVerifiedDir(path, false, nil, 0)
	if err != nil {
		return err
	}
	defer chain.close()
	return VerifyPrivateDirHandle(chain.leaf())
}

func privateDirInfo(path string) (os.FileInfo, error) {
	chain, err := openVerifiedDir(path, false, nil, windows.READ_CONTROL)
	if err != nil {
		return nil, err
	}
	defer chain.close()
	if err := checkPrivateDirHandle(uintptr(chain.leaf())); err != nil {
		return nil, err
	}
	var duplicate windows.Handle
	if err := windows.DuplicateHandle(windows.CurrentProcess(), chain.leaf(), windows.CurrentProcess(), &duplicate, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(duplicate), path)
	defer file.Close()
	return file.Stat()
}

func checkPrivateDirHandle(raw uintptr) error {
	handle := windows.Handle(raw)
	if err := verifyPrivateDirOwner(handle); err != nil {
		return err
	}
	// An existing root may inherit its entries (older agents created the
	// default store under the protected data directory, so it carries only
	// inherited SYSTEM and Administrators entries); every entry must still
	// meet the private policy.
	conforms, err := privateDACLConformsHandle(handle, false)
	if err != nil {
		return err
	}
	if !conforms {
		return errors.New("directory access list grants access to another account or lacks full control for the service account")
	}
	return nil
}

func ensurePrivateDirInRoot(root *os.Root, relative string) error {
	base, err := root.Open(".")
	if err != nil {
		return err
	}
	defer base.Close()
	sa, err := PrivateDirSecurityAttributes()
	if err != nil {
		return err
	}
	components, err := splitWindowsComponents(relative)
	if err != nil {
		return err
	}
	chain := &dirChain{}
	defer chain.close()
	parent := windows.Handle(base.Fd())
	for _, component := range components {
		access := uint32(windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | windows.WRITE_DAC)
		handle, err := openRelativeComponent(parent, component, access, shareNoDelete, windows.FILE_OPEN_IF, ntDirOptions, sa)
		if err != nil {
			return err
		}
		chain.handles = append(chain.handles, handle)
		if err := rejectReparseOrNonDir(handle, component); err != nil {
			return err
		}
		parent = handle
	}
	if len(chain.handles) == 0 {
		return errors.New("relative directory is required")
	}
	if err := verifyPrivateDirOwner(chain.leaf()); err != nil {
		return err
	}
	// Setting a DACL on a directory re-propagates its inheritable entries to
	// every existing child, so it is applied only when the directory does not
	// already carry the private DACL (one created just above with the private
	// security attributes already does).
	conforms, err := privateDACLConformsHandle(chain.leaf(), true)
	if err != nil {
		return err
	}
	if conforms {
		return nil
	}
	if err := applyPrivateDACLInRoot(chain.leaf()); err != nil {
		return err
	}
	conforms, err = privateDACLConformsHandle(chain.leaf(), true)
	if err != nil {
		return err
	}
	if !conforms {
		return errors.New("directory access list could not be made private")
	}
	return nil
}

// applyPrivateDACLInRoot is applyPrivateDACL; a test seam.
var applyPrivateDACLInRoot = applyPrivateDACL

// privateDirPolicy derives the DACL policy from the private-directory
// descriptor: its trustees are the only ones allowed, and every one of them
// except Administrators needs full control (SYSTEM, and the agent's own
// account when it is not SYSTEM).
func privateDirPolicy(requireProtected bool) (privateDACLPolicy, error) {
	expected, err := PrivateDirSecurityAttributes()
	if err != nil {
		return privateDACLPolicy{}, err
	}
	policy := privateDACLPolicy{allowed: map[string]bool{}, fullAccess: map[string]bool{}, requireProtected: requireProtected}
	for _, fields := range directoryACEFields(expected.SecurityDescriptor.String()) {
		policy.allowed[fields[5]] = true
		if fields[5] != "BA" {
			policy.fullAccess[fields[5]] = true
		}
	}
	return policy, nil
}

// privateDACLConformsHandle reads the directory's DACL through handle and
// checks it against the private-directory policy.
func privateDACLConformsHandle(handle windows.Handle, requireProtected bool) (bool, error) {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false, fmt.Errorf("read directory access list: %w", err)
	}
	policy, err := privateDirPolicy(requireProtected)
	if err != nil {
		return false, err
	}
	return privateDACLConforms(sd.String(), policy), nil
}

func ensureDir(path string, mode os.FileMode, private bool) error {
	if !private {
		chain, err := openVerifiedDir(path, true, nil, 0)
		if err != nil {
			return err
		}
		chain.close()
		return nil
	}
	sa, err := PrivateDirSecurityAttributes()
	if err != nil {
		return err
	}
	// WRITE_DAC is requested on the final component so an already-existing
	// directory can be repaired through the same pinned handle rather than by
	// reopening a pathname. A directory's owner always holds WRITE_DAC
	// implicitly, so this does not narrow which directories we can adopt.
	chain, err := openVerifiedDir(path, true, sa, windows.WRITE_DAC)
	if err != nil {
		return err
	}
	defer chain.close()

	// The owner check comes first and is never repaired: it is what stops the
	// agent adopting a directory another local identity created.
	if err := verifyPrivateDirOwner(chain.leaf()); err != nil {
		return err
	}
	if err := applyPrivateDACL(chain.leaf()); err != nil {
		return err
	}
	return verifyPrivateDirDACLProtected(chain.leaf())
}

// baseTempAccess is what installFile needs on its temporary without any
// SecurityApplier: write the content, set attributes, publish (rename needs
// DELETE) and, on failure, discard through the same handle.
const baseTempAccess = uint32(windows.GENERIC_WRITE | windows.DELETE | windows.FILE_WRITE_ATTRIBUTES | windows.FILE_READ_ATTRIBUTES)

// isSecurityAccessRefusal reports whether an exclusive create failed because
// of the access mask rather than the target: NtCreateFile answers
// STATUS_PRIVILEGE_NOT_HELD when ACCESS_SYSTEM_SECURITY is requested without
// SeSecurityPrivilege enabled, and STATUS_ACCESS_DENIED when a filter or
// volume policy refuses WRITE_DAC/WRITE_OWNER. The Win32 spellings
// (ERROR_PRIVILEGE_NOT_HELD, ERROR_ACCESS_DENIED) are accepted too because
// windows.NTStatus has no Is method mapping between the two families.
func isSecurityAccessRefusal(err error) bool {
	for _, target := range []error{
		windows.STATUS_PRIVILEGE_NOT_HELD, windows.STATUS_ACCESS_DENIED,
		windows.ERROR_PRIVILEGE_NOT_HELD, windows.ERROR_ACCESS_DENIED,
	} {
		if errors.Is(err, target) {
			return true
		}
	}
	return false
}

// discardTemporary marks an unpublished temporary for deletion through its
// own open handle: clear read-only (a read-only file refuses delete
// disposition), then set FILE_DISPOSITION_INFO. The file goes when the handle
// closes.
func discardTemporary(handle windows.Handle) error {
	basic := fileBasicInfo{FileAttributes: windows.FILE_ATTRIBUTE_NORMAL}
	if err := setBasicInfo(handle, &basic); err != nil {
		return fmt.Errorf("clear temporary attributes: %w", err)
	}
	// FILE_DISPOSITION_INFO is a single BOOLEAN DeleteFile, padded to 4 bytes.
	buf := make([]byte, 4)
	buf[0] = 1
	return windows.SetFileInformationByHandle(handle, windows.FileDispositionInfo, &buf[0], uint32(len(buf)))
}

// createTemporary and publishTemporary are installFile's exclusive create and
// atomic publish. They are variables only so tests can inject a create or
// rename failure that no real filesystem produces on demand; production never
// reassigns them.
var (
	createTemporary = func(parent windows.Handle, name string, access uint32) (windows.Handle, error) {
		return openRelativeComponent(parent, name, access, shareFile, windows.FILE_CREATE, ntFileOptions, nil)
	}
	publishTemporary = renameRelative
)

func installFile(base, relative, source string, mode os.FileMode, modTime time.Time, owner *Owner, winAttrs uint32, sec *SecurityApplier, removeSource bool, input *os.File, wrap func(io.Reader) io.Reader, at *Placement) ([]error, error) {
	parent := base
	if dir := filepath.Dir(relative); dir != "." {
		parent = filepath.Join(base, dir)
	}
	// The chain stays open for the whole operation, including the publish, so
	// no component can be swapped between the walk and the write.
	chain, err := openVerifiedDir(parent, true, nil, 0)
	if err != nil {
		return nil, fmt.Errorf("open target parent: %w", err)
	}
	defer chain.close()
	parentHandle := chain.leaf()
	if err := at.check(itemAt(parentHandle, filepath.Base(relative))); err != nil {
		return nil, err
	}

	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, fmt.Errorf("generate temporary name: %w", err)
	}
	tempName := ".breeze-restore-" + hex.EncodeToString(random[:])
	tempAccess := baseTempAccess
	if sec != nil {
		// The creator of a new file is granted the access it asks for, so the
		// security rights the applier needs (WRITE_DAC/WRITE_OWNER, and
		// ACCESS_SYSTEM_SECURITY only when the caller holds
		// SeSecurityPrivilege) are requested on the exclusive create itself.
		tempAccess |= sec.Access
	}
	tempHandle, err := createTemporary(parentHandle, tempName, tempAccess)
	var secWarn error
	if err != nil && sec != nil && !sec.Required && isSecurityAccessRefusal(err) {
		// R39: the security descriptor is fidelity, never a reason to lose
		// the file. The refusal is about the EXTRA access (e.g.
		// ACCESS_SYSTEM_SECURITY without SeSecurityPrivilege), so retry the
		// exclusive create once with the base mask, skip Apply (the handle
		// could not honour it) and report the file as restored with a warning.
		if sec.Failure != nil {
			*sec.Failure = err
		} else {
			secWarn = fmt.Errorf("could not reapply security descriptor: %w", err)
		}
		sec = nil
		tempHandle, err = createTemporary(parentHandle, tempName, baseTempAccess)
	}
	if err != nil {
		return nil, fmt.Errorf("create target temporary file: %w", err)
	}
	temp := os.NewFile(uintptr(tempHandle), tempName)
	committed := false
	defer func() {
		if committed {
			_ = temp.Close()
			return
		}
		// Discard through the still-open pinned handle first: it already
		// holds DELETE and FILE_WRITE_ATTRIBUTES, whereas a by-name reopen is
		// checked against whatever DACL the applier just wrote — a restrictive
		// captured descriptor can deny exactly the rights needed to clear
		// read-only and delete, orphaning a .breeze-restore-<hex> file.
		discardErr := discardTemporary(tempHandle)
		_ = temp.Close()
		if discardErr != nil {
			// The temporary may already carry FILE_ATTRIBUTE_READONLY from the
			// manifest mode, which would make the delete below refuse.
			_ = clearReadOnlyRelative(parentHandle, tempName)
			_ = deleteRelative(parentHandle, tempName)
		}
	}()

	// FSCTL_SET_SPARSE must be issued on the EMPTY temporary, before any
	// content is copied in: NTFS only treats a file as sparse from the point
	// the flag is set, so a post-copy ioctl would restore the attribute but
	// nothing else. Failure is a fidelity warning, never a failed restore.
	sparseWarn := maybeSetSparse(tempHandle, winAttrs)

	src, err := openInstallSource(source, input)
	if err != nil {
		return nil, fmt.Errorf("open staging file: %w", err)
	}
	var content io.Reader = src
	if wrap != nil {
		content = wrap(content)
	}
	var holeWarn, copyErr error
	if winAttrs&windows.FILE_ATTRIBUTE_SPARSE_FILE != 0 && sparseWarn == nil {
		// #6446: the temporary really is sparse now, so recreate the holes
		// instead of allocating every zero run the source left unallocated.
		holeWarn, copyErr = copySparse(temp, tempHandle, content)
	} else {
		_, copyErr = io.Copy(temp, content)
	}
	closeErr := src.Close()
	if copyErr != nil {
		return nil, fmt.Errorf("copy staging file: %w", copyErr)
	}
	if closeErr != nil {
		return nil, closeErr
	}

	var warnings []error
	if secWarn != nil {
		warnings = append(warnings, secWarn)
	}
	if sparseWarn != nil {
		warnings = append(warnings, sparseWarn)
	}
	if holeWarn != nil {
		warnings = append(warnings, holeWarn)
	}
	if owner != nil {
		// Unix uid/gid has no Windows meaning. #5520's walker never records an
		// Owner on Windows, so this only happens for a manifest captured
		// elsewhere; say so rather than silently dropping it.
		warnings = append(warnings, errors.New("unix ownership is not applied on Windows"))
	}
	// The manifest's captured attributes (#5407) win over the mode-derived
	// guess: Hidden/System/Temporary/NotContentIndexed have no Unix mode
	// equivalent at all, and ReadOnly is recorded directly rather than
	// inferred from the owner-write bit. SPARSE_FILE is excluded here — it is
	// not settable through a basic-information write and was already applied
	// via FSCTL_SET_SPARSE above. When winAttrs is 0 (a non-Windows backup or
	// any pre-#5407 manifest) the previous mode-derived behavior is preserved
	// byte for byte.
	settable := winAttrs & installableWinAttrs
	basic := fileBasicInfo{FileAttributes: windows.FILE_ATTRIBUTE_NORMAL}
	switch {
	case settable != 0:
		// FILE_ATTRIBUTE_NORMAL is only valid when it stands alone.
		basic.FileAttributes = settable
		if mode != 0 && mode.Perm()&0o200 == 0 {
			basic.FileAttributes |= windows.FILE_ATTRIBUTE_READONLY
		}
	case mode != 0 && mode.Perm()&0o200 == 0:
		basic.FileAttributes = windows.FILE_ATTRIBUTE_READONLY
	}
	if !modTime.IsZero() {
		ft := windows.NsecToFiletime(modTime.UnixNano())
		stamp := int64(ft.HighDateTime)<<32 | int64(ft.LowDateTime)
		basic.LastWriteTime = stamp
		basic.ChangeTime = stamp
	}
	if err := setBasicInfo(tempHandle, &basic); err != nil {
		warnings = append(warnings, fmt.Errorf("apply file attributes: %w", err))
	}
	// The captured security descriptor (W06a) goes on the pinned temporary's
	// handle before publication, so it can never be redirected onto another
	// file by a reparse point swapped into the path afterwards.
	if sec != nil && sec.Apply != nil {
		if err := sec.Apply(uintptr(tempHandle)); err != nil {
			if sec.Required {
				return nil, fmt.Errorf("apply security descriptor: %w", err)
			}
			warnings = append(warnings, fmt.Errorf("apply security descriptor: %w", err))
		}
	}
	if err := temp.Sync(); err != nil {
		return nil, fmt.Errorf("sync target temporary file: %w", err)
	}

	destination := filepath.Base(relative)
	if err := publishTemporary(tempHandle, parentHandle, destination); err != nil {
		if !errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.STATUS_ACCESS_DENIED) {
			return nil, fmt.Errorf("publish target file: %w", err)
		}
		// A destination carrying FILE_ATTRIBUTE_READONLY (very common for
		// restored app config, D19) refuses to be replaced. Clear the attribute
		// through a handle opened relative to the SAME pinned parent, so this
		// retry cannot be redirected either, then rename exactly once more.
		if clearErr := clearReadOnlyRelative(parentHandle, destination); clearErr != nil {
			return nil, fmt.Errorf("publish target file: %w", err)
		}
		if retryErr := publishTemporary(tempHandle, parentHandle, destination); retryErr != nil {
			return nil, fmt.Errorf("publish target file: %w", retryErr)
		}
	}
	committed = true
	// Only now: a rename can change the identity on FAT volumes.
	at.placed(itemOf(tempHandle))
	if removeSource {
		if err := os.Remove(source); err != nil && !os.IsNotExist(err) {
			warnings = append(warnings, fmt.Errorf("remove staging file: %w", err))
		}
	}
	return warnings, nil
}

func setBasicInfo(handle windows.Handle, info *fileBasicInfo) error {
	return windows.SetFileInformationByHandle(handle, windows.FileBasicInfo,
		(*byte)(unsafe.Pointer(info)), uint32(unsafe.Sizeof(*info)))
}

// renameRelativeExUnsupported latches once a kernel tells us it does not know
// FileRenameInformationEx, so we stop paying for the probe.
var renameRelativeExUnsupported atomic.Bool

// renameRelative publishes the open file at handle as name under parent,
// atomically replacing whatever name currently refers to. RootDirectory is the
// pinned parent handle, so the destination is resolved relative to a directory
// we hold open — never from a path string the kernel would re-resolve.
//
// This deliberately uses the NATIVE NtSetInformationFile rather than Win32's
// SetFileInformationByHandle(FileRenameInfo). The Win32 wrapper does not honour
// a non-NULL RootDirectory — it expects FileName to be a fully qualified path
// and returns ERROR_INVALID_PARAMETER otherwise, which is how the first
// handle-relative attempt failed on a Windows Server 2022 lab host. Only the
// native call gives us the renameat equivalent the rest of the design assumes.
//
// FileRenameInformationEx (class 65) is preferred because POSIX semantics let
// the rename replace a destination that other handles still have open. Without
// it, two restores publishing to the same destination collide: the winner holds
// its handle until installFile returns and the sibling's rename fails with
// STATUS_SHARING_VIOLATION (105 of 200 concurrent installs failed that way on
// the lab host). Class 10 remains the fallback for pre-Server-2016 kernels,
// with a short bounded retry for the same reason.
func renameRelative(handle, parent windows.Handle, name string) error {
	if err := validWindowsComponent(name); err != nil {
		return err
	}
	if !renameRelativeExUnsupported.Load() {
		err := setRenameInformation(handle, parent, name, fileRenameInformationEx,
			windows.FILE_RENAME_REPLACE_IF_EXISTS|windows.FILE_RENAME_POSIX_SEMANTICS)
		if err == nil {
			return nil
		}
		switch {
		case errors.Is(err, windows.STATUS_INVALID_INFO_CLASS), errors.Is(err, windows.STATUS_NOT_SUPPORTED):
			// The kernel does not know class 65 at all: latch, and never probe
			// again in this process.
			renameRelativeExUnsupported.Store(true)
		case errors.Is(err, windows.STATUS_INVALID_PARAMETER):
			// Ambiguous — some filesystems (SMB shares, FAT32) answer this for
			// a class they cannot honour, but so does a genuinely malformed
			// request. Fall back for THIS call without latching, since the
			// latch is process-wide and one odd target must not downgrade
			// every later publication.
		default:
			return err
		}
	}
	var err error
	for attempt := 0; attempt < 10; attempt++ {
		err = setRenameInformation(handle, parent, name, windows.FileRenameInformation,
			windows.FILE_RENAME_REPLACE_IF_EXISTS)
		if err == nil || !errors.Is(err, windows.STATUS_SHARING_VIOLATION) {
			return err
		}
		time.Sleep(time.Duration(attempt+1) * time.Millisecond)
	}
	return err
}

// fileRenameInformation mirrors FILE_RENAME_INFORMATION (and its Ex twin, which
// has the identical layout). Go lays this out exactly as the NT ABI does on
// x64: the union at 0, four bytes of padding, RootDirectory at 8,
// FileNameLength at 16 and FileName at 20.
type fileRenameInformation struct {
	ReplaceIfExists uint32
	RootDirectory   windows.Handle
	FileNameLength  uint32
	FileName        [1]uint16
}

// setRenameInformation builds the variable-length request. FileNameLength is in
// BYTES and excludes the terminator.
//
// The buffer is offsetof(FileName)+FileNameLength but NEVER shorter than the
// whole struct: the kernel checks Length >= sizeof(FILE_RENAME_INFORMATION)
// (24 on x64) BEFORE it looks at FileNameLength, so a one-character
// destination — 20+2 = 22 — is rejected with STATUS_INFO_LENGTH_MISMATCH. A
// real restore hits this: "…\assure\src\x".
func setRenameInformation(handle, parent windows.Handle, name string, class uint32, flags uint32) error {
	nameUTF16, err := windows.UTF16FromString(name)
	if err != nil {
		return err
	}
	nameLen := len(nameUTF16)*2 - 2
	if nameLen <= 0 {
		return errors.New("publication name is empty")
	}
	var layout fileRenameInformation
	size := int(unsafe.Offsetof(layout.FileName)) + nameLen
	if minimum := int(unsafe.Sizeof(layout)); size < minimum {
		size = minimum
	}
	buf := make([]byte, size)
	info := (*fileRenameInformation)(unsafe.Pointer(&buf[0]))
	info.ReplaceIfExists = flags
	info.RootDirectory = parent
	info.FileNameLength = uint32(nameLen)
	copy((*[windows.MAX_LONG_PATH]uint16)(unsafe.Pointer(&info.FileName[0]))[:nameLen/2:nameLen/2], nameUTF16)

	var iosb windows.IO_STATUS_BLOCK
	return reportAbsence(ntSetRenameInformation(handle, &iosb, &buf[0], uint32(len(buf)), class))
}

// ntSetRenameInformation is the rename syscall itself. It is a variable only so
// the concurrent-replacement test can record exactly when the kernel was
// executing a rename, and with which class (#8491); production never replaces
// it.
var ntSetRenameInformation = windows.NtSetInformationFile

func deleteRelative(parent windows.Handle, name string) error {
	handle, err := openRelativeComponent(parent, name, windows.DELETE, shareFile, windows.FILE_OPEN, ntFileOptions, nil)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	// FILE_DISPOSITION_INFO is a single BOOLEAN DeleteFile, padded to 4 bytes.
	buf := make([]byte, 4)
	buf[0] = 1
	return windows.SetFileInformationByHandle(handle, windows.FileDispositionInfo, &buf[0], uint32(len(buf)))
}

func clearReadOnlyRelative(parent windows.Handle, name string) error {
	handle, err := openRelativeComponent(parent, name,
		windows.FILE_READ_ATTRIBUTES|windows.FILE_WRITE_ATTRIBUTES, shareFile, windows.FILE_OPEN, ntFileOptions, nil)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("destination is a reparse point")
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_READONLY == 0 {
		return errors.New("destination is not read-only")
	}
	attrs := info.FileAttributes &^ windows.FILE_ATTRIBUTE_READONLY
	if attrs == 0 {
		attrs = windows.FILE_ATTRIBUTE_NORMAL
	}
	basic := fileBasicInfo{FileAttributes: attrs}
	return setBasicInfo(handle, &basic)
}

func statFile(base, relative string) (os.FileInfo, error) {
	parent := base
	if dir := filepath.Dir(relative); dir != "." {
		parent = filepath.Join(base, dir)
	}
	chain, err := openVerifiedDir(parent, false, nil, 0)
	if err != nil {
		return nil, err
	}
	defer chain.close()

	name := filepath.Base(relative)
	// Either a file or a directory, as on other platforms: the restore asks
	// whether an excluded folder already exists. Links are refused below.
	handle, err := openRelativeComponent(chain.leaf(), name, windows.FILE_READ_ATTRIBUTES,
		shareFile, windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, nil)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(handle), filepath.Join(parent, name))
	defer func() { _ = f.Close() }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return nil, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return nil, fmt.Errorf("target is a link: %q", name)
	}
	return f.Stat()
}

// symlinkFlagRelative is SYMLINK_FLAG_RELATIVE from ntifs.h; x/sys/windows does
// not export it.
const symlinkFlagRelative = 0x00000001

// reparseHeader is REPARSE_DATA_BUFFER's fixed head: tag, data length, and a
// reserved word. The symlink payload follows immediately.
type reparseHeader struct {
	ReparseTag        uint32
	ReparseDataLength uint16
	Reserved          uint16
}

// symlinkReparsePayload is REPARSE_DATA_BUFFER.SymbolicLinkReparseBuffer minus
// its trailing PathBuffer, which is appended as raw UTF-16.
type symlinkReparsePayload struct {
	SubstituteNameOffset uint16
	SubstituteNameLength uint16
	PrintNameOffset      uint16
	PrintNameLength      uint16
	Flags                uint32
}

// installSymlink recreates a symbolic link entirely relative to the pinned
// parent handle: NtCreateFile creates the placeholder under the parent we hold
// open, then FSCTL_SET_REPARSE_POINT turns THAT HANDLE into a symlink. No path
// string is resolved, so the link cannot be planted through a component
// somebody swapped, and no CreateSymbolicLinkW call re-walks the path.
//
// Creating a symlink needs SeCreateSymbolicLinkPrivilege, which the agent holds
// as SYSTEM. Windows distinguishes file and directory symlinks at creation, so
// the target is probed relative to the same parent handle and the placeholder
// is created as a directory when the target resolves to one — matching what
// os.Symlink does, and defaulting to a file link when the target does not exist
// yet (a dangling link, or one whose target a later pass writes).
func installSymlink(base, relative, linkTarget string, owner *Owner, at *Placement) ([]error, error) {
	if owner != nil {
		return nil, errors.New("unix ownership is not applied on Windows")
	}
	parent := base
	if dir := filepath.Dir(relative); dir != "." {
		parent = filepath.Join(base, dir)
	}
	chain, err := openVerifiedDir(parent, true, nil, 0)
	if err != nil {
		return nil, fmt.Errorf("open target parent: %w", err)
	}
	defer chain.close()
	parentHandle := chain.leaf()
	name := filepath.Base(relative)
	if err := at.check(itemAt(parentHandle, name)); err != nil {
		return nil, err
	}

	// Resume semantics, matching the unix path: an identical link is left
	// alone, a stale link is replaced, and anything that is NOT a symlink is
	// refused rather than destroyed. "Not a symlink" includes a junction or any
	// other reparse tag — replacing one of those would silently discard a mount
	// point an operator put there, which is the same destruction the contract
	// forbids for a regular file.
	switch existing, err := inspectRelative(parentHandle, name); {
	case err == nil && existing.kind == entryReparse && existing.tag == windows.IO_REPARSE_TAG_SYMLINK:
		if existing.linkTarget == linkTarget {
			at.placed(itemAt(parentHandle, name))
			return nil, nil
		}
		if err := deleteRelativeAny(parentHandle, name); err != nil {
			return nil, fmt.Errorf("replace stale link: %w", err)
		}
	case err == nil && existing.kind == entryReparse:
		return nil, fmt.Errorf("%s exists and is a reparse point of tag %#08x, not a symlink", relative, existing.tag)
	case err == nil:
		return nil, fmt.Errorf("%s exists and is not a symlink", relative)
	case !errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND):
		return nil, err
	}

	var warnings []error
	directory, probed := targetIsDirectory(parentHandle, linkTarget)
	if !probed {
		warnings = append(warnings, fmt.Errorf("link target %q could not be classified without a path lookup, so %q was created as a file-shaped link", linkTarget, relative))
	}
	options := uint32(ntFileOptions)
	if directory {
		options = windows.FILE_DIRECTORY_FILE | windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT
	}
	handle, err := openRelativeComponent(parentHandle, name,
		windows.GENERIC_WRITE|windows.FILE_WRITE_ATTRIBUTES|windows.DELETE,
		shareFile, windows.FILE_CREATE, options, nil)
	if err != nil {
		return nil, fmt.Errorf("create link placeholder: %w", err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	if err := setSymlinkReparsePoint(handle, linkTarget); err != nil {
		_ = deleteRelativeAny(parentHandle, name)
		return nil, fmt.Errorf("set link target: %w", err)
	}
	at.placed(itemAt(parentHandle, name)) // handle has no right to read attributes
	return warnings, nil
}

// setSymlinkReparsePoint builds REPARSE_DATA_BUFFER for IO_REPARSE_TAG_SYMLINK
// and applies it to an already-open, empty placeholder.
//
// A relative target is stored verbatim with SYMLINK_FLAG_RELATIVE. An absolute
// target's SubstituteName needs the NT "\??\" prefix while its PrintName stays
// the plain path the user sees.
func setSymlinkReparsePoint(handle windows.Handle, linkTarget string) error {
	buf, err := buildSymlinkReparseBuffer(linkTarget)
	if err != nil {
		return err
	}
	var returned uint32
	return windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT,
		&buf[0], uint32(len(buf)), nil, 0, &returned, nil)
}

// buildSymlinkReparseBuffer lays out REPARSE_DATA_BUFFER for
// IO_REPARSE_TAG_SYMLINK. Split out from the DeviceIoControl call so the layout
// can be asserted directly, without a filesystem or the symlink privilege.
func buildSymlinkReparseBuffer(linkTarget string) ([]byte, error) {
	substitute, flags := substituteName(linkTarget)
	substituteUTF16, err := windows.UTF16FromString(substitute)
	if err != nil {
		return nil, err
	}
	printUTF16, err := windows.UTF16FromString(linkTarget)
	if err != nil {
		return nil, err
	}
	substituteUTF16 = substituteUTF16[:len(substituteUTF16)-1]
	printUTF16 = printUTF16[:len(printUTF16)-1]

	var head reparseHeader
	var payload symlinkReparsePayload
	headerLen := int(unsafe.Sizeof(head))
	payloadLen := int(unsafe.Sizeof(payload))
	pathBytes := (len(substituteUTF16) + len(printUTF16)) * 2
	if headerLen+payloadLen+pathBytes > windows.MAXIMUM_REPARSE_DATA_BUFFER_SIZE {
		return nil, errors.New("link target is too long for a reparse point")
	}
	buf := make([]byte, headerLen+payloadLen+pathBytes)

	h := (*reparseHeader)(unsafe.Pointer(&buf[0]))
	h.ReparseTag = windows.IO_REPARSE_TAG_SYMLINK
	h.ReparseDataLength = uint16(payloadLen + pathBytes)

	p := (*symlinkReparsePayload)(unsafe.Pointer(&buf[headerLen]))
	p.SubstituteNameOffset = 0
	p.SubstituteNameLength = uint16(len(substituteUTF16) * 2)
	p.PrintNameOffset = uint16(len(substituteUTF16) * 2)
	p.PrintNameLength = uint16(len(printUTF16) * 2)
	p.Flags = flags

	// unsafe.Slice over exactly the tail that exists. A cast to a fixed
	// [8192]uint16 array would claim 16KB of a ~40-byte allocation, which
	// -race's checkptr faults on.
	path := unsafe.Slice((*uint16)(unsafe.Pointer(&buf[headerLen+payloadLen])), pathBytes/2)
	copy(path, substituteUTF16)
	copy(path[len(substituteUTF16):], printUTF16)
	return buf, nil
}

// substituteName maps a link target to the SubstituteName an NT reparse point
// wants, plus the reparse flags. PrintName always stays the caller's original
// string.
//
// Blindly prefixing "\??\" is wrong for three real shapes: a target that is
// ALREADY an NT path would become "\??\\??\C:\x"; a Win32 extended path
// "\\?\C:\x" would become "\??\\\?\C:\x"; and a UNC share
// "\\server\share\x" needs the "\??\UNC\server\share\x" form, not a
// prefix in front of the double backslash.
func substituteName(linkTarget string) (string, uint32) {
	switch {
	case strings.HasPrefix(linkTarget, `\??\`):
		// Already an NT path.
		return linkTarget, 0
	case strings.HasPrefix(linkTarget, `\\?\UNC\`):
		return `\??\UNC\` + linkTarget[len(`\\?\UNC\`):], 0
	case strings.HasPrefix(linkTarget, `\\?\`):
		return `\??\` + linkTarget[len(`\\?\`):], 0
	case strings.HasPrefix(linkTarget, `\\`):
		// UNC: \\server\share\x -> \??\UNC\server\share\x
		return `\??\UNC\` + linkTarget[2:], 0
	case filepath.IsAbs(linkTarget):
		return `\??\` + linkTarget, 0
	default:
		return linkTarget, symlinkFlagRelative
	}
}

// driveAbsolute reports whether p is an ordinary drive-letter absolute path
// ("C:\x"). Those are the only absolute targets safe to inspect with a path
// lookup — see targetIsDirectory.
func driveAbsolute(p string) bool {
	if len(p) < 3 {
		return false
	}
	c := p[0]
	isLetter := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
	if !isLetter {
		return false
	}
	return p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}

type relativeEntryKind int

const (
	entryFile relativeEntryKind = iota
	entryDirectory
	entryReparse
)

// relativeEntry is what inspectRelative found: the shape, and for a reparse
// point its tag plus (for a symlink) its PrintName.
type relativeEntry struct {
	kind       relativeEntryKind
	tag        uint32
	linkTarget string
}

// inspectRelative reports what name is, relative to parent, without following
// it.
func inspectRelative(parent windows.Handle, name string) (relativeEntry, error) {
	handle, err := openRelativeComponent(parent, name, windows.FILE_READ_ATTRIBUTES,
		shareFile, windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, nil)
	if err != nil {
		return relativeEntry{}, err
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return relativeEntry{}, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		tag, target := readReparsePoint(handle)
		return relativeEntry{kind: entryReparse, tag: tag, linkTarget: target}, nil
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return relativeEntry{kind: entryDirectory}, nil
	}
	return relativeEntry{kind: entryFile}, nil
}

// readReparsePoint returns an open reparse point's tag and, for a symlink, its
// PrintName. A tag we cannot parse still comes back, so the caller can refuse
// it by tag rather than mistaking it for a stale link.
func readReparsePoint(handle windows.Handle) (uint32, string) {
	buf := make([]byte, windows.MAXIMUM_REPARSE_DATA_BUFFER_SIZE)
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_GET_REPARSE_POINT,
		nil, 0, &buf[0], uint32(len(buf)), &returned, nil); err != nil {
		return 0, ""
	}
	var head reparseHeader
	var payload symlinkReparsePayload
	headerLen := int(unsafe.Sizeof(head))
	payloadLen := int(unsafe.Sizeof(payload))
	if int(returned) < headerLen {
		return 0, ""
	}
	h := (*reparseHeader)(unsafe.Pointer(&buf[0]))
	if h.ReparseTag == windows.IO_REPARSE_TAG_MOUNT_POINT {
		// A junction or volume mount point: its substitute name without
		// the "\??\" prefix, which installJunction compares against.
		target, _ := junctionTargetFromBuffer(buf[:returned])
		return h.ReparseTag, target
	}
	if h.ReparseTag != windows.IO_REPARSE_TAG_SYMLINK || int(returned) < headerLen+payloadLen {
		return h.ReparseTag, ""
	}
	p := (*symlinkReparsePayload)(unsafe.Pointer(&buf[headerLen]))
	start := headerLen + payloadLen + int(p.PrintNameOffset)
	end := start + int(p.PrintNameLength)
	if p.PrintNameLength == 0 || end > int(returned) || end > len(buf) {
		return h.ReparseTag, ""
	}
	name := unsafe.Slice((*uint16)(unsafe.Pointer(&buf[start])), int(p.PrintNameLength)/2)
	return h.ReparseTag, windows.UTF16ToString(name)
}

// targetIsDirectory decides the file/directory shape of the link to create, and
// reports whether it could decide at all.
//
// A RELATIVE target is walked under the pinned parent handle, so it never
// leaves the tree being restored. An absolute target is only inspected when it
// is an ordinary drive-letter path: that os.Stat is the one string this package
// hands the kernel after the walk, and a manifest is attacker-influenced input.
// A UNC target such as \\attacker\share\x would make a SYSTEM-privileged
// restore authenticate outbound to a host of the attacker's choosing purely to
// classify a link. Any other absolute shape (UNC, \\?\, \??\, a device
// path) is therefore NOT probed: the link is created file-shaped and the caller
// records a warning.
func targetIsDirectory(parent windows.Handle, linkTarget string) (isDir bool, probed bool) {
	if filepath.IsAbs(linkTarget) || strings.HasPrefix(linkTarget, `\\`) {
		if !driveAbsolute(linkTarget) {
			return false, false
		}
		info, err := os.Stat(linkTarget)
		if err != nil {
			// A dangling target is a file-shaped link, exactly as os.Symlink
			// would produce; that is a decision, not a failure to decide.
			return false, true
		}
		return info.IsDir(), true
	}
	clean, err := CleanRelative(linkTarget)
	if err != nil {
		return false, true
	}
	current := parent
	var opened []windows.Handle
	defer func() {
		for _, h := range opened {
			_ = windows.CloseHandle(h)
		}
	}()
	components, err := splitWindowsComponents(clean)
	if err != nil {
		return false, true
	}
	for _, component := range components {
		handle, err := openRelativeComponent(current, component, windows.FILE_READ_ATTRIBUTES,
			shareFile, windows.FILE_OPEN, windows.FILE_SYNCHRONOUS_IO_NONALERT, nil)
		if err != nil {
			return false, true
		}
		opened = append(opened, handle)
		current = handle
	}
	if current == parent {
		return false, true
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(current, &info); err != nil {
		return false, true
	}
	return info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0, true
}

// deleteRelativeAny removes a file, directory or reparse point relative to
// parent. deleteRelative only opens non-directories.
func deleteRelativeAny(parent windows.Handle, name string) error {
	var lastErr error
	for _, options := range []uint32{
		windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT,
		windows.FILE_DIRECTORY_FILE | windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT,
	} {
		handle, err := openRelativeComponent(parent, name, windows.DELETE, shareFile, windows.FILE_OPEN, options, nil)
		if err != nil {
			lastErr = err
			continue
		}
		buf := make([]byte, 4)
		buf[0] = 1
		err = windows.SetFileInformationByHandle(handle, windows.FileDispositionInfo, &buf[0], uint32(len(buf)))
		_ = windows.CloseHandle(handle)
		if err == nil {
			return nil
		}
		lastErr = err
	}
	// Carry the NTSTATUS/Win32 error out: "could not remove" on its own tells
	// an operator nothing about whether it was a sharing violation, a missing
	// privilege, or a name that was gone already.
	if lastErr != nil {
		return fmt.Errorf("could not remove %q: %w", name, lastErr)
	}
	return fmt.Errorf("could not remove %q", name)
}

func installDir(base, relative string, mode os.FileMode, applyMode bool, owner *Owner, modTime time.Time, at *Placement) error {
	// openVerifiedDir creates each missing component relative to the previous
	// component's pinned handle and rejects a reparse point at every one, so a
	// directory entry can never be created through an ancestor an earlier pass
	// linked away.
	chain, err := openVerifiedDir(filepath.Join(base, relative), true, nil, windows.FILE_WRITE_ATTRIBUTES)
	if err != nil {
		return fmt.Errorf("open target directory: %w", err)
	}
	defer chain.close()

	if owner != nil {
		return errors.New("unix ownership is not applied on Windows")
	}
	if err := at.check(itemOf(chain.leaf())); err != nil {
		return err
	}
	// Windows has no Unix directory mode; the DACL is the equivalent and a
	// restored tree inherits the destination's, which is what an operator
	// restoring into their own tree expects. applyMode is therefore ignored
	// here rather than mistranslated into FILE_ATTRIBUTE_READONLY.
	_ = applyMode
	_ = mode
	if !modTime.IsZero() {
		ft := windows.NsecToFiletime(modTime.UnixNano())
		stamp := int64(ft.HighDateTime)<<32 | int64(ft.LowDateTime)
		basic := fileBasicInfo{LastWriteTime: stamp, ChangeTime: stamp}
		if err := setBasicInfo(chain.leaf(), &basic); err != nil {
			return fmt.Errorf("apply directory modification time: %w", err)
		}
	}
	at.placed(itemOf(chain.leaf()))
	return nil
}

// installableWinAttrs is the subset of the backup manifest's captured Windows
// attributes (#5407) that a basic-information write can set on the pinned
// temporary. It is applied as a mask so a corrupt or hostile manifest cannot
// smuggle in an attribute the restore never intended to honor (DIRECTORY,
// REPARSE_POINT, and friends). SPARSE_FILE is preserved too but goes through
// maybeSetSparse instead — see its comment.
const installableWinAttrs = uint32(
	windows.FILE_ATTRIBUTE_READONLY |
		windows.FILE_ATTRIBUTE_HIDDEN |
		windows.FILE_ATTRIBUTE_SYSTEM |
		windows.FILE_ATTRIBUTE_TEMPORARY |
		windows.FILE_ATTRIBUTE_NOT_CONTENT_INDEXED)

// maybeSetSparse marks handle's file sparse when the manifest recorded
// FILE_ATTRIBUTE_SPARSE_FILE. Returns a warning (never a hard error) so a
// filesystem that does not support sparse files — FAT32, exFAT, a network
// redirector — degrades to a fully-allocated restore instead of failing it.
//
// Setting the flag alone restores SPARSENESS, not the hole map: bytes written
// afterwards are allocated, zeroes included. The callers recreate the holes
// from the content itself (#6446) — copySparse while filling the pinned
// temporary, punchHolesByPath for a file already written by pathname.
func maybeSetSparse(handle windows.Handle, winAttrs uint32) error {
	if winAttrs&windows.FILE_ATTRIBUTE_SPARSE_FILE == 0 {
		return nil
	}
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_SPARSE,
		nil, 0, nil, 0, &returned, nil); err != nil {
		return fmt.Errorf("mark restored file sparse: %w", err)
	}
	return nil
}

func applyDirSecurity(base, relative string, sec SecurityApplier) error {
	// The same pinned, reparse-refusing walk installDir uses, opening only
	// (never creating), with the applier's access on the final component.
	chain, err := openVerifiedDir(filepath.Join(base, relative), false, nil, sec.Access)
	if err != nil {
		return fmt.Errorf("open target directory: %w", err)
	}
	defer chain.close()
	return sec.Apply(uintptr(chain.leaf()))
}

func openRegularAt(base *os.File, name string, writable bool) (*os.File, error) {
	access := uint32(windows.GENERIC_READ)
	if writable {
		access |= windows.GENERIC_WRITE
	}
	h, err := openRelativeComponent(windows.Handle(base.Fd()), name, access, shareFile, windows.FILE_OPEN, ntFileOptions, nil)
	if err != nil {
		return nil, err
	}
	var info windows.ByHandleFileInformation
	err = windows.GetFileInformationByHandle(h, &info)
	if err == nil && info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		err = fmt.Errorf("%q is a reparse point", name)
	}
	if err != nil {
		_ = windows.CloseHandle(h)
		return nil, err
	}
	return os.NewFile(uintptr(h), filepath.Join(base.Name(), name)), nil
}
