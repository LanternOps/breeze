package config

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// Read-only verification of an agent ProgramData path.
//
// The service repairs the ProgramData tree at startup
// (EnforceProgramDataTreePermissions), but other agent processes — the
// desktop-session helpers in particular — never run that pass and may not
// have the rights to repair anything. A process that is about to load code
// from, or write sensitive state into, ProgramData must therefore check the
// path itself: VerifyProgramDataPath walks from the ProgramData root down to
// the path and requires every component to be a real file or directory (not
// a junction, symbolic link or other reparse point), owned by SYSTEM,
// Administrators or TrustedInstaller, with no DACL entry that lets any other
// principal write, delete or change permissions on it. It never changes
// anything.
//
// The ACL evaluation is platform-neutral so it can be exercised with fakes;
// only reading a path's security (readProgramDataPathSecurity) is Windows
// specific.

const (
	sidLocalSystem      = "S-1-5-18"
	sidAdministrators   = "S-1-5-32-544"
	sidTrustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"

	aceTypeAccessAllowed              = 0x00
	aceTypeAccessDenied               = 0x01
	aceTypeAccessDeniedObject         = 0x06
	aceTypeAccessDeniedCallback       = 0x0A
	aceTypeAccessDeniedCallbackObject = 0x0C
	aceFlagInheritOnly                = 0x08

	// programDataWriteMask is every right that lets a principal change a file
	// or directory, its contents, or its security: write/append data (add
	// file/subdirectory), write extended attributes, delete child, write
	// attributes, DELETE, WRITE_DAC, WRITE_OWNER, MAXIMUM_ALLOWED,
	// GENERIC_ALL and GENERIC_WRITE.
	programDataWriteMask uint32 = 0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 |
		0x00000100 | 0x00010000 | 0x00040000 | 0x00080000 | 0x02000000 |
		0x10000000 | 0x40000000
)

// programDataACE is one DACL entry. SID is empty for entry types whose
// layout does not carry the SID at the standard offset.
type programDataACE struct {
	Type  uint8
	Flags uint8
	Mask  uint32
	SID   string
}

// programDataPathSecurity is the state of one path, read without following a
// link at that path.
type programDataPathSecurity struct {
	Exists bool
	// Reparse is set for any reparse point; NameSurrogate additionally for
	// the kinds that redirect to another location (junctions, symbolic
	// links). Owner/DACL are not read for a name surrogate: the link
	// object's own security says nothing about where it points.
	Reparse       bool
	NameSurrogate bool
	OwnerSID      string
	DACLPresent   bool
	// Unreadable: the entry exists but this process may not read its owner
	// and DACL (its DACL denies it). The agent's own entries never deny
	// SYSTEM or Administrators, so such an entry is another account's.
	Unreadable bool
	ACEs       []programDataACE
}

var readProgramDataPathSecurityFn = readProgramDataPathSecurity

// workspaceOwnerSIDFn returns the SID of the user this process runs as; a
// seam so tests can name it.
var workspaceOwnerSIDFn = workspaceOwnerSID

// VerifyProgramDataPath reports, read-only, whether path and every directory
// between the agent's ProgramData root and it are real objects owned by
// SYSTEM, Administrators or TrustedInstaller that no other principal can
// write. A missing component returns an error matching os.ErrNotExist.
//
// In a support session the root is the session's private folder (ConfigDir
// returns it), and the user the session runs as is also an accepted owner and
// writer: the folder is private to that user, SYSTEM and Administrators, and
// that user is the one loading the file. No other principal is accepted, so
// a component another user owns or can write is still refused (#7629).
func VerifyProgramDataPath(path string) error {
	if registeredUserWorkspace() != "" {
		return verifyProgramDataChainTrusting(ConfigDir(), path, workspaceOwnerSIDFn())
	}
	return verifyProgramDataChain(ConfigDir(), path)
}

func verifyProgramDataChain(root, path string) error {
	return verifyProgramDataChainTrusting(root, path, "")
}

// verifyProgramDataChainTrusting is verifyProgramDataChain with one extra
// principal (a SID string, or "" for none) accepted as owner and writer.
func verifyProgramDataChainTrusting(root, path, extraTrusted string) error {
	components, err := programDataChain(root, path)
	if err != nil {
		return err
	}
	for _, p := range components {
		sec, err := readProgramDataPathSecurityFn(p)
		if err != nil {
			return fmt.Errorf("read security of %s: %w", p, err)
		}
		if !sec.Exists {
			return fmt.Errorf("%s does not exist: %w", p, os.ErrNotExist)
		}
		if err := checkProgramDataObjectTrusting(p, sec, extraTrusted); err != nil {
			return err
		}
	}
	return nil
}

// programDataChain returns root and every path from root down to path.
func programDataChain(root, path string) ([]string, error) {
	cleanRoot := filepath.Clean(root)
	cleanPath := filepath.Clean(path)
	if strings.EqualFold(cleanPath, cleanRoot) {
		return []string{cleanRoot}, nil
	}
	prefix := cleanRoot + string(filepath.Separator)
	if len(cleanPath) <= len(prefix) || !strings.EqualFold(cleanPath[:len(prefix)], prefix) {
		return nil, fmt.Errorf("%s is not under the agent ProgramData directory %s", path, root)
	}
	chain := []string{cleanRoot}
	cur := cleanRoot
	for _, part := range strings.Split(cleanPath[len(prefix):], string(filepath.Separator)) {
		if part == "" || part == "." || part == ".." {
			return nil, fmt.Errorf("%s is not under the agent ProgramData directory %s", path, root)
		}
		cur = filepath.Join(cur, part)
		chain = append(chain, cur)
	}
	return chain, nil
}

func trustedProgramDataPrincipal(sid string) bool {
	return sid == sidLocalSystem || sid == sidAdministrators || sid == sidTrustedInstaller
}

func isDenyACE(t uint8) bool {
	switch t {
	case aceTypeAccessDenied, aceTypeAccessDeniedObject, aceTypeAccessDeniedCallback, aceTypeAccessDeniedCallbackObject:
		return true
	}
	return false
}

// checkProgramDataObject applies the trust rules to one already-read path.
func checkProgramDataObject(p string, sec programDataPathSecurity) error {
	return checkProgramDataObjectTrusting(p, sec, "")
}

func checkProgramDataObjectTrusting(p string, sec programDataPathSecurity, extraTrusted string) error {
	trusted := func(sid string) bool {
		return trustedProgramDataPrincipal(sid) || (extraTrusted != "" && sid == extraTrusted)
	}
	if sec.NameSurrogate {
		return fmt.Errorf("%s is a link to another location", p)
	}
	if sec.Reparse {
		return fmt.Errorf("%s is a reparse point", p)
	}
	if !trusted(sec.OwnerSID) {
		if extraTrusted != "" {
			return fmt.Errorf("%s owner %s is not this user, SYSTEM, Administrators or TrustedInstaller", p, sec.OwnerSID)
		}
		return fmt.Errorf("%s owner %s is not SYSTEM, Administrators or TrustedInstaller", p, sec.OwnerSID)
	}
	if !sec.DACLPresent {
		return fmt.Errorf("%s has no DACL, which grants everyone full access", p)
	}
	for _, ace := range sec.ACEs {
		if ace.Flags&aceFlagInheritOnly != 0 || isDenyACE(ace.Type) {
			continue
		}
		if ace.Type != aceTypeAccessAllowed {
			return fmt.Errorf("%s has an allow entry of unrecognised entry type 0x%02x", p, ace.Type)
		}
		if trusted(ace.SID) {
			continue
		}
		if ace.Mask&programDataWriteMask != 0 {
			return fmt.Errorf("%s grants write access (0x%08x) to %s", p, ace.Mask&programDataWriteMask, ace.SID)
		}
	}
	return nil
}

// dataRootEntryAction is what the Windows start-up repair does with one entry
// directly in the data folder.
type dataRootEntryAction int

const (
	// dataRootKeep: the agent's own entry (or a link, which the sweep
	// removes). The existing sweep resets its permissions if they are loose.
	dataRootKeep dataRootEntryAction = iota
	// dataRootSetAside: another account wrote it. It is moved out of the
	// data folder unread, never re-owned and kept.
	dataRootSetAside
	// dataRootUndecided: the owner could not be checked (a domain account
	// while the domain is unreachable). It is left exactly as it is and
	// decided again on the next start.
	dataRootUndecided
)

func (a dataRootEntryAction) String() string {
	switch a {
	case dataRootKeep:
		return "keep"
	case dataRootSetAside:
		return "set aside"
	}
	return "undecided"
}

// dataRootEntryDecision decides about an entry directly in the data folder
// from its owner, the same way the Unix repair does: kept when SYSTEM,
// Administrators, TrustedInstaller or an administrator account owns it,
// whatever its DACL (an upgraded install's own files may still carry the
// permissive access rule the folder had before it was hardened); set aside
// when anyone else owns it or its DACL keeps the agent from reading it.
func dataRootEntryDecision(sec programDataPathSecurity) dataRootEntryAction {
	if sec.Unreadable {
		return dataRootSetAside
	}
	if sec.NameSurrogate {
		return dataRootKeep
	}
	switch configOwnerVerdictFor(sec.OwnerSID) {
	case configOwnerUntrusted:
		return dataRootSetAside
	case configOwnerUnverified:
		return dataRootUndecided
	}
	return dataRootKeep
}

// dataRootRecordNames are the files in the data folder whose content decides
// what rollback recovery does: the state, the note of the begun rollback and
// the swap journal (lower case; names compare without case). Repairing one in
// place would keep whatever another account wrote before the repair, so one
// that another account could change is set aside instead.
var dataRootRecordNames = map[string]bool{
	"agent-rollback-state.json": true,
	"agent-rollback-begun.json": true,
	"agent-rollback-swap.json":  true,
}

func isDataRootRecord(name string) bool {
	return dataRootRecordNames[strings.ToLower(name)]
}

// isDataRootStateRecord reports whether name is the rollback state among the
// records. When only the note or journal is set aside, a state that passed
// its own check stays: it holds the outcomes still to send and the records of
// earlier rollbacks, and with no note its active rollback is ended, not acted
// on (rollback.Executor.Reconcile).
func isDataRootStateRecord(name string) bool {
	return strings.ToLower(name) == "agent-rollback-state.json"
}

// dataRootEntryDecisionFor is dataRootEntryDecision for the entry name in the
// data folder: a rollback record (isDataRootRecord) that would be kept but
// whose owner or access list lets another account change it is set aside
// rather than repaired in place.
func dataRootEntryDecisionFor(name string, sec programDataPathSecurity) dataRootEntryAction {
	action := dataRootEntryDecision(sec)
	if action != dataRootKeep || !isDataRootRecord(name) || sec.NameSurrogate {
		return action
	}
	// Only the owner and access list matter here: a record compressed in
	// place carries a reparse point the agent's file check accepts.
	access := sec
	access.Reparse = false
	if checkProgramDataObject(name, access) != nil {
		return dataRootSetAside
	}
	return action
}

// dataRootAsideInfix joins the data folder's name and the time in the name
// of a folder its set-aside entries are moved to (<data>.untrusted-<time>).
const dataRootAsideInfix = ".untrusted-"

// staleDataRootAsideNames returns, among the names in the data folder's
// parent, the set-aside folders of dataDir older than the newest
// agentfile.SetAsideKeep. They are removed before a new one is made (so at
// most SetAsideKeep+1 exist after a pass), and entries written again and
// again cannot fill the disk. Only names ending in
// a time the agent writes (agentfile.IsSetAsideTime) are set-aside folders.
func staleDataRootAsideNames(dataDir string, names []string) []string {
	prefix := filepathBase(dataDir) + dataRootAsideInfix
	var aside []string
	for _, name := range names {
		if strings.HasPrefix(name, prefix) && agentfile.IsSetAsideTime(name[len(prefix):]) {
			aside = append(aside, name)
		}
	}
	return agentfile.OlderThanNewest(aside, agentfile.SetAsideKeep)
}

// checkDataRootAsideFolder decides, from a folder's security read on its
// handle, whether a folder with the set-aside name is one the agent made:
// the agent creates each with an Administrators owner and a protected access
// list for SYSTEM and Administrators only (windowsProgramDataDirCreateSDDL).
// The owner shows who made the folder; a standard account cannot make SYSTEM
// or Administrators an owner. The protected access list that lets no other
// account write shows that no other account could add entries to it after it
// was made. A name alone shows neither.
func checkDataRootAsideFolder(p string, sec programDataPathSecurity, protected bool) error {
	if !protected {
		return fmt.Errorf("%s does not carry the protected access list the agent gives its set-aside folders", p)
	}
	return checkProgramDataObject(p, sec)
}

// dataRootAsideToRemove splits the set-aside folders among names (the data
// folder's parent) into those to remove and those left. Only folders whose
// name ends in a time the agent writes (agentfile.IsSetAsideTime) and that
// check accepts (made by the agent) count: the newest agentfile.SetAsideKeep
// of them are kept and older ones removed. A name with the set-aside prefix
// and another ending, or a folder check refuses, is left, never removed, and
// not counted.
func dataRootAsideToRemove(dataDir string, names []string, check func(name string) error) (remove, left []string) {
	prefix := filepathBase(dataDir) + dataRootAsideInfix
	var own []string
	for _, name := range names {
		if !strings.HasPrefix(name, prefix) || len(name) == len(prefix) {
			continue
		}
		if !agentfile.IsSetAsideTime(name[len(prefix):]) || check(name) != nil {
			left = append(left, name)
			continue
		}
		own = append(own, name)
	}
	sort.Strings(left)
	return staleDataRootAsideNames(dataDir, own), left
}

// filepathBase is the last element of a path in either separator style, so
// the decision above reads Windows paths the same on every platform.
func filepathBase(p string) string {
	p = strings.TrimRight(p, `\/`)
	if i := strings.LastIndexAny(p, `\/`); i >= 0 {
		return p[i+1:]
	}
	return p
}
