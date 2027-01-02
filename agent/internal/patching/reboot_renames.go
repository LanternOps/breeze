package patching

// Pending file renames that a restart cannot apply (#13881).
//
// Windows applies PendingFileRenameOperations early in boot. An entry it could
// not apply (a print-driver swap whose files the spooler holds, for one) can
// stay in the value across any number of restarts. Counting every entry as a
// pending reboot then keeps the device in "Reboot pending" for good, holds
// firmware lanes that refuse to run while a reboot is pending, and keeps a
// suspended BitLocker volume waiting.
//
// The rule: a rename that was already there before the last restart and is
// still there after it is stale, and is not a reason to restart again. One
// added after the restart counts as before, until a restart has had its
// chance at it too.
//
// The tracker remembers, across agent restarts and upgrades, the renames it
// last saw and the boot it saw them in. It stores a short digest of each rename,
// never a path. Whatever it cannot vouch for (no state, a state file it cannot
// read or trust, no boot identity, an implausibly long list) means every rename
// counts, which is the behaviour before this change: the failure direction is a
// device that still shows "Reboot pending", never one that hides a restart it
// needs.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
)

const (
	// pendingRenameStateFile lives in the agent data directory, next to the
	// reboot deferral ledger.
	pendingRenameStateFile = "pending_file_renames.json"

	renameStateVersion = 1

	// maxTrackedRenames bounds the state file. A list longer than this is
	// counted in full and not remembered.
	maxTrackedRenames = 1000

	// renameDigestLen is the hex length of one rename's digest (64 bits).
	renameDigestLen = 16

	// minRestartBootAdvance is how far the boot time must move, together with a
	// new BootId, for the agent to treat it as a restart. See isRestart.
	minRestartBootAdvance = 120 // seconds
)

// renameBoot identifies one boot of the machine.
type renameBoot struct {
	// ID is the boot counter Windows keeps under PrefetchParameters\BootId.
	ID string `json:"id"`
	// Time is the boot time, Unix seconds.
	Time int64 `json:"time"`
}

// isRestart reports whether cur is a restart after prev. Both signals must
// agree. A new BootId whose boot time has not advanced is treated as a resume,
// not a restart: a Fast Startup power-on resumes the kernel session, and the
// boot-time renames do not run. A moved boot time alone is not enough either:
// it is derived from the wall clock, which a time sync can shift by hours
// within one boot.
func (prev renameBoot) isRestart(cur renameBoot) bool {
	return prev.ID != cur.ID && cur.Time >= prev.Time+minRestartBootAdvance
}

// renameState is the on-disk record.
type renameState struct {
	Version int        `json:"version"`
	Boot    renameBoot `json:"boot"`
	// Seen is the digest of every rename present at the last read in Boot.
	Seen []string `json:"seen,omitempty"`
	// Stale is the subset of Seen already present before Boot began.
	Stale []string `json:"stale,omitempty"`
}

func (s *renameState) valid() bool {
	if s.Version != renameStateVersion || s.Boot.ID == "" || s.Boot.Time <= 0 {
		return false
	}
	if len(s.Seen) > maxTrackedRenames || len(s.Stale) > len(s.Seen) {
		return false
	}
	for _, d := range s.Seen {
		if !validRenameDigest(d) {
			return false
		}
	}
	for _, d := range s.Stale {
		if _, found := slices.BinarySearch(s.Seen, d); !found {
			return false
		}
	}
	return slices.IsSorted(s.Seen) && slices.IsSorted(s.Stale)
}

func (s *renameState) equal(o *renameState) bool {
	return o != nil && s.Version == o.Version && s.Boot == o.Boot &&
		slices.Equal(s.Seen, o.Seen) && slices.Equal(s.Stale, o.Stale)
}

func validRenameDigest(d string) bool {
	if len(d) != renameDigestLen {
		return false
	}
	_, err := hex.DecodeString(d)
	return err == nil
}

// renameDigests reduces a PendingFileRenameOperations value to the sorted,
// de-duplicated digests of its renames. The value is a list of pairs: a source
// and a destination, empty for a delete. Paths compare case-insensitively, as
// Windows does.
func renameDigests(entries []string) []string {
	out := make([]string, 0, (len(entries)+1)/2)
	for i := 0; i < len(entries); i += 2 {
		dst := ""
		if i+1 < len(entries) {
			dst = entries[i+1]
		}
		sum := sha256.Sum256([]byte("breeze-pending-rename:" + strings.ToLower(entries[i]) + "\x00" + strings.ToLower(dst)))
		out = append(out, hex.EncodeToString(sum[:renameDigestLen/2]))
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// renameStore holds the state file. When there is none, Load returns an error
// for which errors.Is(err, os.ErrNotExist) is true.
type renameStore interface {
	Load() ([]byte, error)
	Save([]byte) error
}

// renameTracker decides which pending renames a restart could still apply.
// Safe for concurrent use: DetectPendingReboot is called from several
// goroutines.
type renameTracker struct {
	mu    sync.Mutex
	store renameStore
	boot  func() (renameBoot, bool)

	// state is what this process last loaded or decided; nil until loaded, or
	// when there was nothing usable to load.
	state  *renameState
	loaded bool
	// saved is false while state has not reached the store.
	saved bool
	// The warned flags and staleLogged keep a failing disk, a refused file or
	// a stuck list from logging on every heartbeat.
	loadWarned     bool
	saveWarned     bool
	bootWarned     bool
	oversizeWarned bool
	staleLogged    int
}

func newRenameTracker(store renameStore, boot func() (renameBoot, bool)) *renameTracker {
	return &renameTracker{store: store, boot: boot}
}

// applicable returns how many of the renames in entries a restart could still
// apply: all of them, less those already present before the current boot.
func (t *renameTracker) applicable(entries []string) int {
	return len(t.fresh(renameDigests(entries)))
}

// fresh returns the digests, from the sorted, de-duplicated digests, of the
// renames a restart could still apply: all of them, less those already present
// before the current boot. digests is the whole observation: a rename the
// tracker saw before and that is not in it has gone.
func (t *renameTracker) fresh(digests []string) []string {
	if t == nil {
		return digests
	}
	boot, ok := t.boot()

	t.mu.Lock()
	defer t.mu.Unlock()
	if !ok || boot.ID == "" || boot.Time <= 0 {
		if !t.bootWarned && len(digests) > 0 {
			t.bootWarned = true
			log.Warn("boot identity unavailable; counting every pending file rename")
		}
		return digests
	}
	if len(digests) > maxTrackedRenames {
		if !t.oversizeWarned {
			t.oversizeWarned = true
			log.Info("too many pending file renames to track; counting every one", "renames", len(digests))
		}
		return digests
	}
	prev, trusted := t.loadLocked()
	if !trusted {
		return digests
	}
	if prev == nil && len(digests) == 0 {
		return nil // nothing seen and nothing to remember
	}
	next := advanceRenameState(prev, boot, digests)
	if !next.equal(prev) || !t.saved {
		t.state = next
		t.saveLocked()
	}
	if n := len(next.Stale); n > 0 && n != t.staleLogged {
		log.Info("ignoring pending file renames that a restart did not apply",
			"stale", n, "total", len(digests))
	}
	t.staleLogged = len(next.Stale)
	return subtractSorted(digests, next.Stale)
}

// advanceRenameState is the state after reading digests in boot.
func advanceRenameState(prev *renameState, boot renameBoot, digests []string) *renameState {
	next := &renameState{Version: renameStateVersion, Boot: boot, Seen: digests}
	if prev == nil {
		return next
	}
	if !prev.Boot.isRestart(boot) {
		// The same boot. Keep the recorded boot while the BootId is unchanged.
		// If the BootId changed without it counting as a restart (a resume),
		// adopt the new boot, so a later clock change is not compared against
		// the old id and mistaken for a restart.
		if prev.Boot.ID == boot.ID {
			next.Boot = prev.Boot
		}
		next.Stale = intersectSorted(prev.Stale, digests)
		return next
	}
	// A restart since prev: everything prev saw that is still here survived it.
	next.Stale = intersectSorted(prev.Seen, digests)
	return next
}

// subtractSorted returns the members of sorted a that are not in sorted b.
func subtractSorted(a, b []string) []string {
	var out []string
	for _, d := range a {
		if _, found := slices.BinarySearch(b, d); !found {
			out = append(out, d)
		}
	}
	return out
}

func intersectSorted(a, b []string) []string {
	var out []string
	for _, d := range a {
		if _, found := slices.BinarySearch(b, d); found {
			out = append(out, d)
		}
	}
	return out
}

// loadLocked returns the remembered state, loading it on first use. trusted is
// false when the store fails for any reason other than there being no file
// (unreadable, or refused as untrusted, which includes a data directory that
// was not verified): the caller then counts every rename and leaves the file
// alone, and the next call tries again. Callers hold t.mu.
func (t *renameTracker) loadLocked() (state *renameState, trusted bool) {
	if t.loaded {
		return t.state, true
	}
	data, err := t.store.Load()
	switch {
	case err == nil:
	case errors.Is(err, os.ErrNotExist):
		t.loaded = true
		return nil, true
	default:
		if !t.loadWarned {
			t.loadWarned = true
			msg := "pending file rename state unreadable; counting every pending rename"
			if _, untrusted := errors.AsType[*untrustedRecordError](err); untrusted {
				msg = "pending file rename state refused; counting every pending rename"
			}
			log.Warn(msg, "error", err.Error())
		}
		return nil, false
	}
	t.loaded = true
	var s renameState
	if err := json.Unmarshal(data, &s); err != nil {
		log.Warn("pending file rename state is corrupt; starting over", "error", err.Error())
		return nil, true
	}
	if !s.valid() {
		log.Warn("pending file rename state is invalid or from another version; starting over", "version", s.Version)
		return nil, true
	}
	t.state = &s
	t.saved = true
	return t.state, true
}

// saveLocked writes t.state. A failure is logged once and otherwise ignored:
// this process keeps answering from memory, and the next one starts from the
// last state that did reach disk. Callers hold t.mu.
func (t *renameTracker) saveLocked() {
	data, err := json.Marshal(t.state)
	if err == nil {
		err = t.store.Save(data)
	}
	if err != nil {
		t.saved = false
		if !t.saveWarned {
			t.saveWarned = true
			log.Warn("could not save pending file rename state", "error", err.Error())
		}
		return
	}
	t.saved = true
	t.saveWarned = false
}

// fileRenameStore keeps the state in a file. read is how the file is read: on
// Windows, the trusted-record reader used for the pending restart record.
type fileRenameStore struct {
	path string
	read func(string) ([]byte, error)
}

func (s fileRenameStore) Load() ([]byte, error) { return s.read(s.path) }

func (s fileRenameStore) Save(data []byte) error {
	return writeFileAtomic(s.path, data)
}

// Registry locations the Windows detector reads.
const (
	sessionManagerKey   = `SYSTEM\CurrentControlSet\Control\Session Manager`
	wuRebootRequiredKey = `SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired`
	cbsRebootPendingKey = `SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending`

	// The two pending rename values under sessionManagerKey. Both are
	// REG_MULTI_SZ lists of source and destination pairs that Windows applies
	// at boot; PendingFileRenameOperations2 is a value, not a subkey (#13927).
	pendingFileRenamesValue  = "PendingFileRenameOperations"
	pendingFileRenames2Value = "PendingFileRenameOperations2"
)

// windowsRebootRegistry is the part of the registry the Windows detector reads.
type windowsRebootRegistry interface {
	// KeyExists reports whether an HKLM key exists.
	KeyExists(path string) bool
	// PendingFileRenames returns the named value under sessionManagerKey: nil
	// and no error when it is absent, an error when it cannot be read.
	PendingFileRenames(value string) ([]string, error)
}

// renameReadWarn and renameRead2Warn log an unreadable pending rename value
// once each.
var renameReadWarn, renameRead2Warn sync.Once

// detectWindowsPendingReboot is DetectPendingReboot on Windows, with the
// registry and the rename tracker passed in. A nil tracker counts every rename.
func detectWindowsPendingReboot(reg windowsRebootRegistry, renames *renameTracker) (bool, []string) {
	var reasons []string

	// 1. Windows Update RebootRequired key
	if reg.KeyExists(wuRebootRequiredKey) {
		reasons = append(reasons, "Windows Update requires reboot")
	}

	// 2. Component Based Servicing RebootPending key
	if reg.KeyExists(cbsRebootPendingKey) {
		reasons = append(reasons, "Component servicing reboot pending")
	}

	// 3 and 4. Pending file rename operations (files locked during an update)
	// in either value, less those a restart already failed to apply.
	pending1, pending2 := pendingRenames(reg, renames)
	if pending1 {
		reasons = append(reasons, "Pending file rename operations")
	}
	if pending2 {
		reasons = append(reasons, "Pending file rename operations (v2)")
	}

	return len(reasons) > 0, reasons
}

// pendingRenames reports whether PendingFileRenameOperations and
// PendingFileRenameOperations2 each hold a rename a restart could still apply.
//
// The tracker sees the renames of both values as one observation, and sees it
// even when both are empty or absent: it must see a rename go away, or one that
// comes back after a restart would read as stale, and a rename read from one
// value alone would make the tracker forget the other value's history.
//
// An unreadable value counts as no renames, as PendingFileRenameOperations
// always has. The tracker is then left alone, since it would read the unread
// value's renames as gone, and the other value's renames all count.
func pendingRenames(reg windowsRebootRegistry, renames *renameTracker) (pending1, pending2 bool) {
	entries1, err1 := reg.PendingFileRenames(pendingFileRenamesValue)
	if err1 != nil {
		renameReadWarn.Do(func() {
			log.Warn("PendingFileRenameOperations unreadable; not counted", "error", err1.Error())
		})
	}
	entries2, err2 := reg.PendingFileRenames(pendingFileRenames2Value)
	if err2 != nil {
		renameRead2Warn.Do(func() {
			log.Warn("PendingFileRenameOperations2 unreadable; not counted", "error", err2.Error())
		})
	}
	digests1, digests2 := renameDigests(entries1), renameDigests(entries2)
	if err1 != nil || err2 != nil {
		return err1 == nil && len(digests1) > 0, err2 == nil && len(digests2) > 0
	}

	all := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(digests1), digests2...))))
	fresh := renames.fresh(all)
	return len(intersectSorted(digests1, fresh)) > 0, len(intersectSorted(digests2, fresh)) > 0
}
