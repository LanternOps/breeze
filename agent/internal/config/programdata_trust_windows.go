//go:build windows

package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// reparseTagNameSurrogate is the bit Windows sets on reparse tags that
// redirect to another named location (IO_REPARSE_TAG_MOUNT_POINT for
// junctions, IO_REPARSE_TAG_SYMLINK, ...). Other reparse points — e.g. WOF
// compressed or deduplicated files — hold their own data in place.
const reparseTagNameSurrogate = 0x20000000

// resetNestedProgramDataSDDL gives a nested entry a SYSTEM owner and an
// empty explicit DACL; applied with UNPROTECTED_DACL_SECURITY_INFORMATION
// the entry then carries only what it inherits from its (hardened) parent.
const resetNestedProgramDataSDDL = `O:SYD:`

var errProgramDataPathNotALink = errors.New("path is not a reparse point")

func fileAttributes(path string) (uint32, bool, error) {
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, false, err
	}
	attrs, err := windows.GetFileAttributes(p16)
	if err != nil {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return 0, false, nil
		}
		return 0, false, fmt.Errorf("get attributes of %s: %w", path, err)
	}
	return attrs, true, nil
}

// programDataPathIsLink reports whether path itself is a reparse point.
// GetFileAttributes does not follow a reparse point at the final component,
// so this describes the link, not its target. A missing path is not a link.
func programDataPathIsLink(path string) (bool, error) {
	attrs, exists, err := fileAttributes(path)
	if err != nil || !exists {
		return false, err
	}
	return attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0, nil
}

// removeProgramDataLink deletes the reparse point at path. For a directory
// link (junction or directory symbolic link) RemoveDirectory removes the
// link itself and never touches the target; for a file link DeleteFile does
// the same. Nothing here recurses, and a path that is not a reparse point is
// refused rather than deleted.
func removeProgramDataLink(path string) error {
	attrs, exists, err := fileAttributes(path)
	if err != nil {
		return err
	}
	if !exists {
		return nil
	}
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		return fmt.Errorf("%s: %w", path, errProgramDataPathNotALink)
	}
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		if err := windows.RemoveDirectory(p16); err != nil {
			return fmt.Errorf("remove directory link %s: %w", path, err)
		}
		return nil
	}
	if err := windows.DeleteFile(p16); err != nil {
		return fmt.Errorf("remove file link %s: %w", path, err)
	}
	return nil
}

func reparseTag(path string) (uint32, error) {
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	var fd windows.Win32finddata
	h, err := windows.FindFirstFile(p16, &fd)
	if err != nil {
		return 0, fmt.Errorf("read reparse tag of %s: %w", path, err)
	}
	_ = windows.FindClose(h)
	return fd.Reserved0, nil
}

// readProgramDataPathSecurity reads path's link state, owner and DACL
// without following a link at path.
func readProgramDataPathSecurity(path string) (programDataPathSecurity, error) {
	attrs, exists, err := fileAttributes(path)
	if err != nil {
		return programDataPathSecurity{}, err
	}
	if !exists {
		return programDataPathSecurity{}, nil
	}
	sec := programDataPathSecurity{Exists: true}
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		sec.Reparse = true
		tag, terr := reparseTag(path)
		// An unreadable tag is treated as a link: fail closed.
		if terr != nil || tag&reparseTagNameSurrogate != 0 {
			sec.NameSurrogate = true
			return sec, nil
		}
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return programDataPathSecurity{}, fmt.Errorf("get security info on %s: %w", path, err)
	}
	if err := parseProgramDataSecurity(sd, path, &sec); err != nil {
		return programDataPathSecurity{}, err
	}
	return sec, nil
}

// parseProgramDataSecurity fills sec's owner and DACL from sd (read by path or
// from a handle).
func parseProgramDataSecurity(sd *windows.SECURITY_DESCRIPTOR, path string, sec *programDataPathSecurity) error {
	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("read owner on %s: %w", path, err)
	}
	if owner != nil {
		sec.OwnerSID = owner.String()
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
			return nil // no DACL present: DACLPresent stays false
		}
		return fmt.Errorf("read DACL on %s: %w", path, err)
	}
	if dacl == nil {
		return nil // NULL DACL
	}
	sec.DACLPresent = true
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return fmt.Errorf("read DACL entry %d on %s: %w", i, path, err)
		}
		e := programDataACE{Type: ace.Header.AceType, Flags: ace.Header.AceFlags, Mask: uint32(ace.Mask)}
		if e.Type == aceTypeAccessAllowed || e.Type == aceTypeAccessDenied {
			e.SID = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		sec.ACEs = append(sec.ACEs, e)
	}
	return nil
}

// resetProgramDataTreeContents sweeps dir without following links. A link
// is removed (the link only, never its target); an entry that fails
// checkProgramDataObject gets a SYSTEM owner and inherited-only permissions
// from its hardened parent, and everything below it is swept too, since a
// principal that controlled the entry controlled its content. With full set
// every subtree is swept; otherwise only dir's direct entries and the
// subtrees under entries that failed. It returns the links it could not
// remove, and the first other error.
//
// In the data folder, a direct entry another account wrote is not re-owned
// and kept: it is set aside (dataRootAside), as the Unix repair does,
// because the agent acts on files there (the rollback state and journal).
// An entry whose owner cannot be checked is left untouched and the folder is
// reported untrusted for this pass.
func resetProgramDataTreeContents(dir string, full bool) ([]string, error) {
	var stuck []string
	var firstErr error
	note := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	dataRoot := strings.EqualFold(filepath.Clean(dir), filepath.Clean(programDataSetAsideRootFn()))
	aside := dataRootAside{dir: dir}
	recordAside, stateAside := false, false
	var walk func(d string, all bool)
	walk = func(d string, all bool) {
		entries, err := os.ReadDir(d)
		if err != nil {
			note(fmt.Errorf("list %s: %w", d, err))
			return
		}
		top := dataRoot && d == dir
		for _, e := range entries {
			p := filepath.Join(d, e.Name())
			var sec programDataPathSecurity
			if top {
				// An entry that denies the agent is reported, not an error.
				sec, err = readEntrySecurity(p)
			} else {
				sec, err = readProgramDataPathSecurity(p)
			}
			if err != nil {
				note(err)
				continue
			}
			if !sec.Exists {
				continue
			}
			if top {
				switch dataRootEntryDecisionFor(e.Name(), sec) {
				case dataRootSetAside:
					err := aside.move(e.Name(), sec.OwnerSID)
					note(err)
					if err == nil && isDataRootRecord(e.Name()) {
						recordAside = true
						if isDataRootStateRecord(e.Name()) {
							stateAside = true
						}
					}
					continue
				case dataRootUndecided:
					log.Warn("Left an entry in the agent data folder unchanged: its owner could not be checked; it is decided again on the next start", "path", p, "owner", sec.OwnerSID)
					note(fmt.Errorf("the owner %s of %s could not be checked", sec.OwnerSID, p))
					continue
				}
			}
			if sec.NameSurrogate {
				if err := removeProgramDataLink(p); err != nil {
					log.Warn("Failed to remove a link inside an agent ProgramData directory", "path", p, "error", err.Error())
					stuck = append(stuck, p)
					continue
				}
				log.Warn("Removed a link inside an agent ProgramData directory; its target was left untouched", "path", p)
				continue
			}
			untrusted := checkProgramDataObject(p, sec) != nil
			if untrusted {
				log.Warn("Resetting the owner and permissions of an entry inside an agent ProgramData directory that other principals could change", "path", p)
				note(resetNestedProgramDataEntry(p))
			}
			if !sec.Reparse && e.IsDir() && (all || untrusted) {
				walk(p, true)
			}
		}
	}
	walk(dir, full)
	if recordAside {
		// The rollback records belong together: recovery must never act on
		// a journal or note another account could change, so the note and
		// journal go with the one set aside. A state that passed its own
		// check stays (isDataRootStateRecord). A record already moved is
		// gone from the listing.
		if entries, err := os.ReadDir(dir); err != nil {
			note(fmt.Errorf("list %s: %w", dir, err))
		} else {
			for _, e := range entries {
				if isDataRootRecord(e.Name()) && (stateAside || !isDataRootStateRecord(e.Name())) {
					note(aside.move(e.Name(), "set aside with the other rollback records"))
				}
			}
		}
	}
	return stuck, firstErr
}

// programDataSetAsideRootFn names the folder whose direct entries another
// account wrote are set aside rather than re-owned: the data folder. A seam
// for tests.
var programDataSetAsideRootFn = GetDataDir

// dataRootAside moves entries out of the data folder into a sibling folder,
// <data>.untrusted-<time>, created on first use with the hardened
// SYSTEM/Administrators descriptor. The entries keep their own owner and
// DACL there; nothing reads that folder.
type dataRootAside struct {
	dir, to string
}

func (a *dataRootAside) move(name, owner string) error {
	from := filepath.Join(a.dir, name)
	if a.to == "" {
		// Prune before making this pass's folder, so it is never among the
		// folders pruned (after a clock step back it sorts oldest).
		pruneDataRootAside(a.dir)
		to := a.dir + dataRootAsideInfix + time.Now().UTC().Format("20060102T150405.000000000Z")
		if err := createMainAgentDirectory(to, windowsProgramDataDirCreateSDDL); err != nil {
			return fmt.Errorf("create %s: %w", to, err)
		}
		a.to = to
	}
	if err := renameEntry(from, filepath.Join(a.to, name)); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if _, lerr := os.Lstat(from); errors.Is(lerr, os.ErrNotExist) {
				return nil // removed since the listing
			}
			// The entry is still there, so the destination folder is gone:
			// the next move makes a new one.
			a.to = ""
		}
		return fmt.Errorf("set aside %s: %w", from, err)
	}
	log.Warn("Set aside an entry another account wrote in the agent data folder; it was not adopted", "path", from, "owner", owner, "keptIn", a.to)
	return nil
}

// pruneDataRootAside removes the set-aside folders of dataDir the agent
// made, beyond the newest few (dataRootAsideToRemove). Whether a folder is
// one the agent made is read on its own handle (readDataRootAsideFolder,
// checkDataRootAsideFolder). A folder with the set-aside name that the agent
// did not make is never removed: it is reported once per pass and left; its
// disk use is charged to the account that owns it. os.RemoveAll removes
// relative to open handles and never enters a link or junction it meets.
// Failures are logged and retried on the next set-aside.
func pruneDataRootAside(dataDir string) {
	parent := filepath.Dir(dataDir)
	entries, err := os.ReadDir(parent)
	if err != nil {
		log.Warn("Could not list older set-aside folders of the agent data folder", "path", parent, "error", err.Error())
		return
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	remove, left := dataRootAsideToRemove(dataDir, names, func(name string) error {
		full := filepath.Join(parent, name)
		sec, protected, err := readDataRootAsideFolder(full)
		if err != nil {
			return err
		}
		return checkDataRootAsideFolder(full, sec, protected)
	})
	if len(left) > 0 {
		log.Warn("Left folders with the set-aside name that the agent did not make; they are not removed", "path", parent, "folders", strings.Join(left, ", "))
	}
	for _, name := range remove {
		full := filepath.Join(parent, name)
		if err := os.RemoveAll(full); err != nil {
			log.Warn("Could not remove an older set-aside folder of the agent data folder", "path", full, "error", err.Error())
		}
	}
}

// readDataRootAsideFolder reads a folder's attributes, owner, access list and
// whether that list is protected, from a handle opened without following a
// reparse point. Anything that is not a real folder is reported as a link so
// the check refuses it.
func readDataRootAsideFolder(path string) (programDataPathSecurity, bool, error) {
	p16, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return programDataPathSecurity{}, false, err
	}
	h, err := windows.CreateFile(p16, windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return programDataPathSecurity{}, false, fmt.Errorf("open %s: %w", path, err)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &data); err != nil {
		return programDataPathSecurity{}, false, fmt.Errorf("read attributes of %s: %w", path, err)
	}
	sec := programDataPathSecurity{Exists: true}
	if data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || data.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		sec.Reparse, sec.NameSurrogate = true, true
		return sec, false, nil
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return programDataPathSecurity{}, false, fmt.Errorf("get security info on %s: %w", path, err)
	}
	if err := parseProgramDataSecurity(sd, path, &sec); err != nil {
		return programDataPathSecurity{}, false, err
	}
	control, _, err := sd.Control()
	if err != nil {
		return programDataPathSecurity{}, false, fmt.Errorf("read security control of %s: %w", path, err)
	}
	return sec, control&windows.SE_DACL_PROTECTED != 0, nil
}

func resetNestedProgramDataEntry(path string) error {
	sd, err := windows.SecurityDescriptorFromString(resetNestedProgramDataSDDL)
	if err != nil {
		return fmt.Errorf("parse reset descriptor: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return fmt.Errorf("extract reset owner: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		// A nil DACL here would mean "everyone full access" — never apply it.
		return fmt.Errorf("reset descriptor has no empty DACL: %v", err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION,
		owner, nil, dacl, nil); err != nil {
		return fmt.Errorf("reset owner/permissions on %s: %w", path, err)
	}
	return nil
}
