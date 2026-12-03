package desktop

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
)

// errWallpaperNoInteractiveDesktop marks a backend failure caused by where the
// calling process runs, not by the record: on Windows a process with no
// interactive window station (the service, in session 0) cannot set any
// user's wallpaper (#13043). Such a failure is never counted as a recovery
// attempt.
var errWallpaperNoInteractiveDesktop = errors.New("this process has no interactive desktop")

// wallpaperRecordOwner reports whose wallpaper this process suppresses and
// whether it can restore one at all. Off Windows it is ("", true): the
// record keeps its shared name and every process recovers it, as before.
//
// On Windows the wallpaper belongs to the user signed in to the process's
// session (#13043). The owner is that user's SID, and the record is named for
// it so each user's helper recovers only its own user's wallpaper. A process
// with no such user (the service in session 0, a helper at the logon screen)
// reports false: it neither recovers nor writes a record, since no process
// could act on a record it wrote. Swapped in tests.
var wallpaperRecordOwner = platformWallpaperRecordOwner

// windowsSessionFacts is what a Windows process knows about where it runs.
type windowsSessionFacts struct {
	sessionKnown    bool
	session         uint32
	sessionUserSID  string // from the session's logon token; "" when unavailable
	processSID      string // the process token's user; "" when unavailable
	processIsSystem bool
}

// wallpaperOwnerFor is the Windows owner decision (#13043), kept pure so it is
// tested on every platform.
//
// The service runs in session 0, which has no interactive window station:
// SPI_SETDESKWALLPAPER fails there, so it owns no record and recovers none
// (nor does a process whose session cannot be read). The desktop helper is
// SYSTEM in the user's session and reads the user from the session's logon
// token (WTSQueryUserToken needs SeTcbPrivilege, which SYSTEM holds). An
// agent run directly by a user cannot query the session token, so its own
// token names the user. A SYSTEM process in a session with no user signed in
// (the logon screen) owns none.
func wallpaperOwnerFor(f windowsSessionFacts) (string, bool) {
	if !f.sessionKnown || f.session == 0 {
		return "", false
	}
	if f.sessionUserSID != "" {
		return f.sessionUserSID, true
	}
	if f.processSID == "" || f.processIsSystem {
		return "", false
	}
	return f.processSID, true
}

// wallpaperRecordName is the recovery record's file name for owner. The
// ownerless name is the shared one every platform used before #13043.
func wallpaperRecordName(owner string) string {
	if owner == "" {
		return wallpaperRecoveryFile
	}
	return "wallpaper_state_" + owner + ".json"
}

// adoptLegacyWallpaperRecord takes over a record written before #13043, which
// has the shared name and no owner, for owner, the user whose helper is
// starting, but only when the wallpaper it names is that user's: inside the
// user's own profile or a shared system location (legacyWallpaperPathAdoptable).
// The shared record was written by whichever session suppressed last, so on a
// PC with several users it may name another user's file; such a record, and
// one whose path cannot be established as this user's, is removed without
// being restored. On a single-user PC it names that user's wallpaper and is
// restored: the only way back from a wallpaper the old version left black.
//
// A record the user already has wins and the legacy one stays put. The rename
// claims the legacy record atomically, so of two helpers starting together
// only one vets it. An adopted record is rewritten carrying owner's SID,
// which recoverIfNeeded requires of every per-user record.
func adoptLegacyWallpaperRecord(dir, ownPath, owner string) {
	legacy := filepath.Join(dir, wallpaperRecoveryFile)
	if legacy == ownPath {
		return
	}
	if _, err := os.Lstat(ownPath); err == nil {
		return // the user's own record stays authoritative
	} else if !errors.Is(err, fs.ErrNotExist) {
		slog.Warn("Cannot check the user's wallpaper recovery record; not adopting the shared one, will retry at the next start",
			"path", ownPath, "error", err.Error())
		return
	}
	if err := os.Rename(legacy, ownPath); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("Failed to adopt the shared wallpaper recovery record; it stays in place and is retried at the next start",
				"path", legacy, "error", err.Error())
		}
		return
	}
	if reason, ok := claimLegacyWallpaperRecord(ownPath, owner); !ok {
		slog.Info("Removed a wallpaper recovery record written before records were per user without restoring it",
			"path", legacy, "reason", reason)
		if err := os.Remove(ownPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("Failed to remove the shared wallpaper recovery record; it will not be restored",
				"path", ownPath, "error", err.Error())
		}
		return
	}
	slog.Info("Adopted a wallpaper recovery record written before records were per user", "path", ownPath)
}

// claimLegacyWallpaperRecord vets the legacy record just renamed to path and,
// when its wallpaper is owner's, rewrites it carrying owner's SID. When the
// record is not adopted it reports why.
func claimLegacyWallpaperRecord(path, owner string) (string, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "the record cannot be read: " + err.Error(), false
	}
	var state WallpaperState
	if err := json.Unmarshal(data, &state); err != nil {
		return "the record is not valid: " + err.Error(), false
	}
	ok, why := legacyWallpaperPathAdoptable(state.WallpaperPath, wallpaperLegacyScope(owner))
	if !ok {
		return why, false
	}
	state.OwnerSID = owner
	if err := writeWallpaperRecord(path, &state); err != nil {
		return "the record's owner cannot be written into it: " + err.Error(), false
	}
	return why, true
}
