package desktop

import (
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

// adoptLegacyWallpaperRecord renames a record written before #13043, which
// has the shared name and no owner, to this process's per-user name, so it is
// recovered for the first user whose helper starts. On a workstation that is
// the user it was suppressed for. A record the user already has wins, and the
// rename is atomic, so two helpers starting together adopt it at most once.
func adoptLegacyWallpaperRecord(dir, ownPath string) {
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
	slog.Info("Adopted a wallpaper recovery record written before records were per user", "path", ownPath)
}
