//go:build darwin && cgo

package userhelper

/*
#cgo LDFLAGS: -framework CoreGraphics -framework ApplicationServices -framework CoreFoundation
#include <CoreGraphics/CoreGraphics.h>
#include <ApplicationServices/ApplicationServices.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdbool.h>

// requestScreenRecording triggers the macOS system prompt asking the user
// to grant Screen Recording permission if not already granted. Returns true
// if permission was already granted. This calls CGRequestScreenCaptureAccess()
// which will show the TCC prompt on first call.
static bool requestScreenRecording(void) {
	return CGRequestScreenCaptureAccess();
}

// checkAccessibilityWithPrompt returns true if accessibility access is granted.
// Uses kAXTrustedCheckOptionPrompt=YES to trigger the macOS system prompt that
// opens System Settings with the binary highlighted. Callers must gate it.
static bool checkAccessibilityWithPrompt(void) {
	CFStringRef key = kAXTrustedCheckOptionPrompt;
	CFBooleanRef value = kCFBooleanTrue;
	CFDictionaryRef opts = CFDictionaryCreate(
		NULL, (const void **)&key, (const void **)&value, 1,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	Boolean trusted = AXIsProcessTrustedWithOptions(opts);
	CFRelease(opts);
	return trusted;
}

// checkAccessibilityNoPrompt returns true if accessibility access is granted.
// Uses kAXTrustedCheckOptionPrompt=NO so no system prompt is shown.
static bool checkAccessibilityNoPrompt(void) {
	CFStringRef key = kAXTrustedCheckOptionPrompt;
	CFBooleanRef value = kCFBooleanFalse;
	CFDictionaryRef opts = CFDictionaryCreate(
		NULL, (const void **)&key, (const void **)&value, 1,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	Boolean trusted = AXIsProcessTrustedWithOptions(opts);
	CFRelease(opts);
	return trusted;
}
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

// tccDBPath is the system TCC database path used to probe Full Disk Access.
// Apple may move this in future macOS versions.
const tccDBPath = "/Library/Application Support/com.apple.TCC/TCC.db"

// tccHelperCommandTimeout bounds opening System Settings.
const tccHelperCommandTimeout = 15 * time.Second

// ProbeTCCPermissions returns the current macOS TCC state for the selected
// desktop context. When allowPrompt is false the check is read-only and will
// not trigger the Accessibility consent flow; only the CLI probe passes true,
// at a person's request (the check loop asks through requestAccessibilityFn,
// which it limits). reportRemoteDesktop fills TCCStatus.RemoteDesktop from
// the same non-capturing check; the CLI probe passes false and fills it from
// its own, explicit capture.
//
// It never captures the screen (#8390): on macOS 15 any capture, even a
// one-pixel CoreGraphics probe, can put the monthly screen-capture
// acknowledgement alert in front of the user, and this runs on every helper
// start and every loop tick.
func ProbeTCCPermissions(desktopContext string, allowPrompt bool, reportRemoteDesktop bool) *ipc.TCCStatus {
	var accessibility bool
	if allowPrompt {
		accessibility = RequestAccessibility()
	} else {
		accessibility = bool(C.checkAccessibilityNoPrompt())
	}

	access := captureAccessFn(desktopContext)
	var remoteDesktop *bool
	if reportRemoteDesktop {
		remoteDesktop = boolPtr(access.CanCapture())
	}

	return &ipc.TCCStatus{
		ScreenRecording:      access.CanCapture(),
		ScreenRecordingState: access.State.String(),
		Accessibility:        accessibility,
		FullDiskAccess:       probeFullDiskAccess(),
		RemoteDesktop:        remoteDesktop,
		CheckedAt:            time.Now().UTC(),
	}
}

// RequestScreenRecording asks macOS for Screen Recording permission via
// CGRequestScreenCaptureAccess(). This is a *prompting* API: whenever macOS
// does not already attribute a grant to this binary it shows the system consent
// dialog. Callers must gate it — see maybeRequestScreenRecording.
func RequestScreenRecording() bool {
	return bool(C.requestScreenRecording())
}

// RequestAccessibility asks macOS for the Accessibility permission and returns
// whether it is already granted. This is a *prompting* API: while the grant is
// missing macOS shows its dialog, unless another permission dialog of this
// process is open; then the request is dropped without an error. Callers must
// gate it, see maybeRequestAccessibility.
func RequestAccessibility() bool {
	return bool(C.checkAccessibilityWithPrompt())
}

// probeFullDiskAccess checks Full Disk Access by attempting to open the system
// TCC database. If we can open it, FDA is granted. Permission errors (EPERM/
// EACCES) indicate FDA is denied. Other errors (e.g., ENOENT if Apple moves
// the DB in a future macOS version) are logged and treated as denied.
func probeFullDiskAccess() bool {
	f, err := os.Open(tccDBPath)
	if err != nil {
		if !errors.Is(err, os.ErrPermission) {
			log.Warn("FDA probe got unexpected error (not permission denied)",
				"path", tccDBPath, "error", err.Error())
		}
		return false
	}
	f.Close()
	return true
}

// RunTCCCheckLoop periodically checks TCC permissions and sends status via IPC.
// It runs an immediate check on start (raising the Screen Recording consent
// dialog only when the permission is missing and we have not asked recently),
// then re-checks at a fast interval while permissions are missing, switching to
// the slower interval once all are granted.
//
// Only the desktop helper prompts (tccLoopPolicyFor), and no check captures
// the screen (#8058, #8390). agentHandlesNotice (AuthResponse
// .AgentHandlesTCCNotice, #10190 W04) silences the helper's own permission
// message: the agent shows the permission notice from these reports.
//
// guard is the helper's side of the self-restart (nil: nothing to wait
// for): when the TCC database says the grant is present but this live
// process still reads denied, the console-user desktop helper exits once so
// launchd starts a copy that sees it (#11292, tcc_restart.go). When the
// database cannot be read, it exits before an action that needs a current
// reading (#15070, tcc_fresh.go).
func RunTCCCheckLoop(conn *ipc.Conn, stopChan chan struct{}, desktopContext, binaryKind string, agentHandlesNotice bool, guard selfRestartGuard) {
	store := primaryDirTCCRestartStore{resolve: func() (string, error) { return tccStateFilePath(tccSelfRestartRecordName) }}
	freshStore := primaryDirTCCRestartStore{resolve: func() (string, error) { return tccStateFilePath(tccFreshRestartRecordName) }}
	startedAt := time.Now()
	loop := startTCCLoop(conn, tccLoopPolicyFor(binaryKind, agentHandlesNotice), desktopContext, store, freshStore, guard,
		tccMarkers{
			dialogShown:     tccMarkerFilePath("tcc-prompted"),
			screenRecording: tccMarkerFilePath("screen-recording-requested"),
			accessibility:   tccMarkerFilePath("accessibility-requested"),
		}, time.Now)

	// Immediate first check (sends full TCC status to the service)
	loop.check()
	if loop.consecutiveFailures >= 3 {
		return
	}

	// Choose interval: fast while permissions are missing or within the fast
	// check window, slow once everything is granted.
	currentInterval := tccFastCheckInterval
	if loop.allGranted {
		currentInterval = tccCheckInterval
	}
	ticker := time.NewTicker(currentInterval)
	defer ticker.Stop()

	for {
		select {
		case <-stopChan:
			return
		case <-ticker.C:
			loop.check()
			if loop.consecutiveFailures >= 3 {
				return
			}

			// Adjust interval: fast while permissions are missing inside the
			// startup window, sooner while a stale-denial restart awaits
			// confirmation or a transient hold (nextInterval).
			wantInterval := loop.nextInterval(time.Since(startedAt))
			if wantInterval != currentInterval {
				currentInterval = wantInterval
				ticker.Reset(currentInterval)
			}
		}
	}
}

func boolPtr(v bool) *bool {
	return &v
}

// tccMarkerFilePath returns the path to a per-user TCC marker file. Uses the
// user's Application Support directory to prevent other processes from
// tampering, falling back to the temp dir when that is unavailable. The
// self-restart record does not use it: it must not fall back (#11292,
// tccStateFilePath).
func tccMarkerFilePath(name string) string {
	cu, err := user.Current()
	if err != nil {
		log.Warn("could not determine current user for TCC marker, using shared path",
			"marker", name, "error", err.Error())
		return filepath.Join(os.TempDir(), "breeze-"+name)
	}
	path, err := tccStateFileIn(cu.HomeDir, name)
	if err != nil {
		log.Warn("could not create Breeze app support dir, falling back to tmp",
			"marker", name, "error", err.Error())
		return filepath.Join(os.TempDir(), fmt.Sprintf("breeze-%s-%s", name, cu.Uid))
	}
	return path
}

// tccStateFilePath is name's path in the current user's state dir, with no
// fallback location.
func tccStateFilePath(name string) (string, error) {
	cu, err := user.Current()
	if err != nil {
		return "", fmt.Errorf("current user: %w", err)
	}
	return tccStateFileIn(cu.HomeDir, name)
}

// showTCCDialog shows the first-run permission dialog (tccDialogScript) and
// opens the settings pane of the first permission it lists when the person
// asks for it. It returns when the dialog closes, tccDialogGiveUp at the
// latest.
func showTCCDialog(missing []string) {
	ctx, cancel := context.WithTimeout(context.Background(), tccDialogCommandTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, "osascript", "-e", tccDialogScript(missing))
	output, err := cmd.Output()
	if err != nil {
		log.Warn("permission dialog not shown or cut off", "missing", missing, "error", err.Error())
		return
	}
	if strings.Contains(string(output), tccDialogOpenSettings) {
		openSettingsForPermission(missing[0])
	}
}

// openSettingsForPermission opens the System Settings pane for the given permission.
// NOTE: These use the legacy x-apple.systempreferences scheme from System Preferences.
// macOS Ventura+ redirects them to System Settings. If Apple drops the redirect,
// update to the x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension format.
func openSettingsForPermission(permission string) {
	url, err := systemSettingsURLForPermission(permission)
	if err != nil {
		log.Warn("refusing to open unknown System Settings permission", "permission", permission)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), tccHelperCommandTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, "open", url)
	if err := cmd.Run(); err != nil {
		log.Warn("failed to open System Settings", "permission", permission, "error", err.Error())
	}
}
