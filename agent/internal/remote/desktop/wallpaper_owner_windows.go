//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// platformWallpaperRecordOwner resolves the user whose wallpaper this process
// suppresses, from what Windows reports about the process; the decision
// itself is wallpaperOwnerFor. Lookup failures are logged: they decide
// whether this process ever recovers a wallpaper.
func platformWallpaperRecordOwner() (string, bool) {
	var session uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session); err != nil {
		slog.Warn("Cannot read this process's Windows session; wallpaper crash recovery is off for it", "error", err.Error())
		return wallpaperOwnerFor(windowsSessionFacts{sessionKnown: false})
	}
	facts := windowsSessionFacts{sessionKnown: true, session: session}
	if session == 0 {
		return wallpaperOwnerFor(facts)
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(session, &token); err != nil {
		// Expected at the logon screen (no user) and for an agent run by a
		// user (no SeTcbPrivilege); the process token decides below.
		slog.Info("No session user token for wallpaper crash recovery", "session", session, "error", err.Error())
	} else {
		if user, err := token.GetTokenUser(); err == nil {
			facts.sessionUserSID = user.User.Sid.String()
		} else {
			slog.Warn("Cannot read the session user for wallpaper crash recovery", "session", session, "error", err.Error())
		}
		_ = token.Close()
	}
	if user, err := windows.GetCurrentProcessToken().GetTokenUser(); err == nil {
		facts.processSID = user.User.Sid.String()
		facts.processIsSystem = user.User.Sid.IsWellKnown(windows.WinLocalSystemSid)
	} else {
		slog.Warn("Cannot read this process's user for wallpaper crash recovery", "error", err.Error())
	}
	return wallpaperOwnerFor(facts)
}

// platformWallpaperLegacyScope reports where a legacy record's wallpaper may
// be for owner to adopt it (#13043): owner's profile directory, as Windows
// records it for that SID, and the Windows directory. Paths are compared
// after following links. A lookup that fails leaves that location out, so
// less is adopted, never more.
func platformWallpaperLegacyScope(owner string) legacyWallpaperScope {
	scope := legacyWallpaperScope{resolve: filepath.EvalSymlinks}
	if dir, err := userProfileDir(owner); err != nil {
		slog.Warn("Cannot find the user's profile directory; a wallpaper recovery record from before the upgrade that names a file in it will not be restored",
			"sid", owner, "error", err.Error())
	} else {
		scope.profileDir = dir
	}
	if dir, err := windows.GetSystemWindowsDirectory(); err != nil || dir == "" {
		slog.Warn("Cannot find the Windows directory for wallpaper crash recovery", "error", fmt.Sprint(err))
	} else {
		scope.sharedDirs = []string{dir}
	}
	return scope
}

// userProfileDir is the profile directory Windows records for sid, under
// HKLM\...\ProfileList: the same answer whether this process holds the
// user's token (the SYSTEM helper) or is the user (an agent run by them).
func userProfileDir(sid string) (string, error) {
	if !strings.HasPrefix(sid, "S-") || strings.ContainsAny(sid, `\/`) {
		return "", fmt.Errorf("not a SID: %q", sid)
	}
	k, err := registry.OpenKey(registry.LOCAL_MACHINE,
		`SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\`+sid, registry.QUERY_VALUE)
	if err != nil {
		return "", err
	}
	defer func() { _ = k.Close() }()
	dir, valType, err := k.GetStringValue("ProfileImagePath")
	if err != nil {
		return "", err
	}
	if valType == registry.EXPAND_SZ {
		if dir, err = registry.ExpandString(dir); err != nil {
			return "", err
		}
	}
	if dir == "" {
		return "", errors.New("ProfileImagePath is empty")
	}
	return dir, nil
}
