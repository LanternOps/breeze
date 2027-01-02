package desktop

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sync"

	"github.com/breeze-rmm/agent/internal/config"
)

// wallpaperBackend is the platform-specific interface for wallpaper manipulation.
type wallpaperBackend interface {
	GetCurrent() (*WallpaperState, error)
	SetSolidBlack() error
	Restore(state *WallpaperState) error
}

// WallpaperState holds the saved wallpaper state for restoration and crash recovery.
type WallpaperState struct {
	WallpaperPath string `json:"wallpaperPath"`
	DesktopEnv    string `json:"desktopEnv,omitempty"` // Linux only
	Suppressed    bool   `json:"suppressed"`
	// RecoveryAttempts counts process starts whose recovery Restore failed,
	// other than for want of an interactive desktop (#13043); the record is
	// dropped at maxWallpaperRecoveryAttempts.
	RecoveryAttempts int `json:"recoveryAttempts,omitempty"`
	// OwnerSID is, on Windows, the SID of the user whose wallpaper this is
	// (#13043). A record is restored only for that user; off Windows records
	// have no owner and it is empty.
	OwnerSID string `json:"ownerSid,omitempty"`
}

// originalWallpaperPath is the path to save as the original before a
// suppress. An empty current wallpaper may be the black an earlier suppress
// left when its restore never ran; saving that would make every later restore
// do nothing (#15618). A suppress changes only the running session, so the
// profile still names the real picture. Both empty means a plain color.
func originalWallpaperPath(current string, profile func() string) string {
	if current != "" {
		return current
	}
	return profile()
}

// vettedProfileWallpaper is path when it may be set as the wallpaper of the
// user whose SID is sid, else "". The user can write any value into their
// profile, such as a network path, and the SYSTEM helper applies it with its
// own rights, so it is held to the same rule as a saved record (#15618).
func vettedProfileWallpaper(sid, path string) string {
	ok, why := legacyWallpaperPathAdoptable(path, wallpaperLegacyScope(sid))
	if !ok {
		slog.Warn("Not taking the profile wallpaper as the original", "reason", why)
		return ""
	}
	return path
}

// WallpaperManager provides refcounted wallpaper suppression with crash recovery.
type WallpaperManager struct {
	mu           sync.Mutex
	refCount     int
	savedState   *WallpaperState
	backend      wallpaperBackend
	recoveryPath string
	// owner is the SID the record belongs to on Windows (wallpaperRecordOwner);
	// "" off Windows.
	owner string
	// pendingRecovery is a crash-recovery record whose startup Restore
	// failed (on macOS, no main screen yet at login). The record file is
	// kept so the next start retries, and the next Suppress saves this
	// original instead of capturing the still-black desktop as "current".
	pendingRecovery *WallpaperState
}

var (
	wallpaperMgrOnce     sync.Once
	wallpaperMgrInstance *WallpaperManager
)

// wallpaperRecoveryFile is the crash-recovery record's shared name inside the
// process's state dir: the live name off Windows, and on Windows the name of
// a record written before records were per user (see wallpaperRecordName).
const wallpaperRecoveryFile = "wallpaper_state.json"

// maxWallpaperRecoveryAttempts bounds how many process starts retry a
// recovery whose Restore keeps failing (for example, the original image was
// deleted) before the record is dropped. A failure for want of an interactive
// desktop is not counted (#13043).
const maxWallpaperRecoveryAttempts = 5

// wallpaperStateDir resolves where the recovery record lives. It is the
// process's own state dir, not the agent data dir: on macOS the wallpaper is
// suppressed and restored by the user-session desktop helper, which runs as
// the console user and cannot write the root-only data dir (#10870), so its
// record lives under ~/Library/Application Support/Breeze. Every process
// that writes the record also reads it back on its next start through this
// same resolver. On Windows the record is named for the session's user, and
// a process that cannot restore writes none (wallpaperRecordOwner, #13043).
// Swapped in tests.
var wallpaperStateDir = config.ProcessDataDir

// GetWallpaperManager returns the package-level singleton WallpaperManager.
// On first call, it checks for a leftover recovery file and restores the
// wallpaper if this process (or an earlier run of it) crashed mid-session.
// A process that cannot restore a wallpaper (the Windows service, #13043)
// skips that and leaves every record for a process that can.
func GetWallpaperManager() *WallpaperManager {
	wallpaperMgrOnce.Do(func() {
		wallpaperMgrInstance = newWallpaperManager(newWallpaperBackend())
	})
	return wallpaperMgrInstance
}

// newWallpaperManager builds a manager whose recovery record lives in the
// resolved state dir, named for the record's owner, and runs crash recovery
// from it. A process that cannot restore gets no record path at all: it
// neither reads, counts, rewrites nor writes a record (#13043).
func newWallpaperManager(backend wallpaperBackend) *WallpaperManager {
	mgr := &WallpaperManager{backend: backend}
	owner, canRestore := wallpaperRecordOwner()
	if !canRestore {
		slog.Info("Wallpaper crash recovery skipped: this process has no signed-in user desktop to restore to (Windows service or logon screen); a helper in the user's session recovers it")
		return mgr
	}
	dir := wallpaperStateDir()
	mgr.owner = owner
	mgr.recoveryPath = filepath.Join(dir, wallpaperRecordName(owner))
	if owner != "" {
		adoptLegacyWallpaperRecord(dir, mgr.recoveryPath, owner)
	}
	mgr.recoverIfNeeded()
	return mgr
}

// Suppress suppresses the desktop wallpaper to solid black. Reference-counted:
// the first call saves the current wallpaper and sets solid black; subsequent
// calls only increment the counter.
func (m *WallpaperManager) Suppress() error {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.refCount++
	if m.refCount > 1 {
		return nil // already suppressed
	}

	var state *WallpaperState
	if m.pendingRecovery != nil {
		// The desktop is still the black we set before a crash (or a failed
		// restore): the original is the one we could not put back.
		cp := *m.pendingRecovery
		state = &cp
		slog.Info("Suppressing wallpaper; keeping the original an earlier restore could not put back", "path", state.WallpaperPath)
	} else {
		var err error
		state, err = m.backend.GetCurrent()
		if err != nil {
			m.refCount--
			return err
		}
	}
	state.Suppressed = true
	m.savedState = state

	if m.recoveryPath == "" {
		slog.Info("Suppressing wallpaper without a crash-recovery record: this process has no signed-in user to record it for")
	} else if err := m.writeRecoveryFile(state); err != nil {
		slog.Warn("Failed to write wallpaper recovery file", "error", err.Error())
		// Continue — suppression still works, just no crash recovery
	}

	if err := m.backend.SetSolidBlack(); err != nil {
		m.refCount--
		m.savedState = nil
		if m.pendingRecovery != nil {
			// Keep the record: it still describes the original that an
			// earlier restore could not put back.
			if werr := m.writeRecoveryFile(m.pendingRecovery); werr != nil {
				slog.Warn("Failed to rewrite wallpaper recovery record", "path", m.recoveryPath, "error", werr.Error())
			}
		} else {
			_ = m.deleteRecoveryFile()
		}
		return err
	}
	m.pendingRecovery = nil

	slog.Info("Wallpaper suppressed to solid black")
	return nil
}

// Restore restores the original wallpaper. Reference-counted: only restores
// when all sessions have called Restore. Idempotent if already at refcount 0.
func (m *WallpaperManager) Restore() error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.refCount <= 0 {
		m.refCount = 0
		return nil
	}

	m.refCount--
	if m.refCount > 0 {
		return nil // other sessions still active
	}

	if m.savedState == nil {
		_ = m.deleteRecoveryFile()
		return nil
	}

	if err := m.backend.Restore(m.savedState); err != nil {
		// Keep the record and the original: the desktop is still black, so
		// the next Suppress must save this original rather than the black,
		// and the next start retries the restore.
		slog.Warn("Failed to restore wallpaper; keeping the record to retry", "path", m.recoveryPath, "error", err.Error())
		m.pendingRecovery = m.savedState
		m.savedState = nil
		return err
	}
	m.savedState = nil
	_ = m.deleteRecoveryFile()

	slog.Info("Wallpaper restored")
	return nil
}

// recoverIfNeeded checks for a leftover recovery file from a crash and
// restores the wallpaper if found. A failed Restore keeps the record (the
// next start retries) and remembers the original for the next Suppress.
// A failure caused by this process having no interactive desktop is not an
// attempt: the record is left exactly as it was (#13043).
func (m *WallpaperManager) recoverIfNeeded() {
	if m.recoveryPath == "" {
		return
	}
	data, err := os.ReadFile(m.recoveryPath)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("Wallpaper recovery record unreadable; a wallpaper left black by a crash will not be restored",
				"path", m.recoveryPath, "error", err.Error())
		}
		return // no recovery file — normal startup
	}

	var state WallpaperState
	if err := json.Unmarshal(data, &state); err != nil {
		slog.Warn("Invalid wallpaper recovery file, removing", "error", err.Error())
		m.removeRecoveryRecord()
		return
	}

	if state.OwnerSID != m.owner {
		slog.Warn("Wallpaper recovery record belongs to another user; removing it without restoring",
			"path", m.recoveryPath, "recordOwner", state.OwnerSID, "owner", m.owner)
		m.removeRecoveryRecord()
		return
	}

	if !state.Suppressed {
		m.removeRecoveryRecord()
		return
	}

	slog.Info("Recovering wallpaper from previous crash", "path", state.WallpaperPath)
	if err := m.backend.Restore(&state); err != nil {
		if errors.Is(err, errWallpaperNoInteractiveDesktop) {
			slog.Warn("Cannot recover wallpaper: this process has no interactive desktop; keeping the record, uncounted, for a process that can",
				"path", m.recoveryPath, "attempts", state.RecoveryAttempts, "error", err.Error())
			m.pendingRecovery = &state
			return
		}
		state.RecoveryAttempts++
		if state.RecoveryAttempts >= maxWallpaperRecoveryAttempts {
			slog.Warn("Failed to recover wallpaper; giving up and removing the record",
				"path", m.recoveryPath, "wallpaper", state.WallpaperPath, "attempts", state.RecoveryAttempts, "error", err.Error())
			m.removeRecoveryRecord()
			return
		}
		slog.Warn("Failed to recover wallpaper; keeping the record for the next session or start",
			"path", m.recoveryPath, "attempts", state.RecoveryAttempts, "error", err.Error())
		if werr := m.writeRecoveryFile(&state); werr != nil {
			slog.Warn("Failed to update wallpaper recovery record", "path", m.recoveryPath, "error", werr.Error())
		}
		m.pendingRecovery = &state
		return
	}
	slog.Info("Wallpaper recovered from previous crash")
	m.removeRecoveryRecord()
}

// removeRecoveryRecord deletes the record, warning when it cannot: a record
// that will not go away is re-restored on every start.
func (m *WallpaperManager) removeRecoveryRecord() {
	if m.recoveryPath == "" {
		return
	}
	if err := os.Remove(m.recoveryPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		slog.Warn("Failed to remove wallpaper recovery record", "path", m.recoveryPath, "error", err.Error())
	}
}

// writeRecoveryFile is a no-op for a manager with no record path: a process
// that cannot restore writes no record (#13043). The record carries the
// manager's owner.
func (m *WallpaperManager) writeRecoveryFile(state *WallpaperState) error {
	if m.recoveryPath == "" {
		return nil
	}
	rec := *state
	rec.OwnerSID = m.owner
	return writeWallpaperRecord(m.recoveryPath, &rec)
}

// writeWallpaperRecord writes state to path, creating its directory.
func writeWallpaperRecord(path string, state *WallpaperState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}

func (m *WallpaperManager) deleteRecoveryFile() error {
	if m.recoveryPath == "" {
		return nil
	}
	return os.Remove(m.recoveryPath)
}
