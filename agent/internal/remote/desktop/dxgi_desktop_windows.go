//go:build windows && !cgo

package desktop

import (
	"errors"
	"fmt"
	"image"
	"log/slog"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// pinCaptureThreadLocked pins the capture goroutine to one OS thread.
// Caller must hold c.mu.
func (c *dxgiCapturer) pinCaptureThreadLocked() {
	if c.captureThreadPinned {
		return
	}
	runtime.LockOSThread()
	c.captureThreadPinned = true
	slog.Debug("Pinned capture goroutine to OS thread")
}

// closeDesktopHandle closes the desktop handle opened via OpenInputDesktop.
// Called during final cleanup (Close).
//
// CloseDesktop refuses a handle that is still some thread's desktop. The
// constructor's handle is on no thread by the time Close runs, unless the
// constructor could not move its thread back off it (it warns then). A handle
// a later desktop switch attached the capture thread to can still be that
// thread's desktop here, and then it stays open.
func (c *dxgiCapturer) closeDesktopHandle() {
	if c.currentDesktop == 0 {
		return
	}
	calls := c.desktopCalls
	if calls == nil {
		calls = win32DesktopCalls{where: "closeDesktopHandle"}
	}
	if err := calls.closeDesktop(c.currentDesktop); err != nil {
		attrs := []any{"desktop", fmt.Sprintf("0x%X", c.currentDesktop), "error", err.Error()}
		if desktopCloseRefusedInUse(err) {
			slog.Debug("CloseDesktop refused: a thread is still on the desktop; the handle stays open", attrs...)
		} else {
			slog.Warn("CloseDesktop failed; the desktop handle stays open", attrs...)
		}
	}
	c.currentDesktop = 0
}

// win32DesktopCalls is desktopCalls over the real Win32 calls. where names the
// caller in the SetThreadDesktop failure log.
type win32DesktopCalls struct{ where string }

func (win32DesktopCalls) openInputDesktop() (uintptr, error) {
	hDesk, _, err := procOpenInputDesktop.Call(
		0,                          // dwFlags
		0,                          // fInherit (FALSE)
		uintptr(desktopGenericAll), // dwDesiredAccess
	)
	if hDesk == 0 {
		return 0, err
	}
	return hDesk, nil
}

func (w win32DesktopCalls) setThreadDesktop(desk uintptr) error {
	ret, _, err := procSetThreadDesktop.Call(desk)
	if ret == 0 {
		logSetThreadDesktopFailure(w.where, desk, err)
		return err
	}
	return nil
}

func (win32DesktopCalls) threadDesktop() uintptr {
	threadID, _, _ := procGetCurrentThreadId.Call()
	desk, _, _ := procGetThreadDesktop.Call(threadID)
	return desk
}

func (win32DesktopCalls) closeDesktop(desk uintptr) error {
	ret, _, err := procCloseDesktop.Call(desk)
	if ret == 0 {
		return err
	}
	return nil
}

// switchToInputDesktop attempts to switch the calling thread to the currently
// active input desktop. This allows DXGI Desktop Duplication to capture the
// Secure Desktop (UAC prompts, lock screen, Ctrl+Alt+Del) when the agent runs
// as an elevated process. Returns true if the desktop was switched.
//
// Must be called before initDXGI() — DuplicateOutput binds to whichever
// desktop is current on the calling thread.
func (c *dxgiCapturer) switchToInputDesktop() bool {
	// SetThreadDesktop is per-thread; keep capture on a single OS thread.
	c.pinCaptureThreadLocked()

	// Open the currently active input desktop.
	// Required to attach to the secure desktop (UAC, lock screen).
	hDesk, _, err := procOpenInputDesktop.Call(
		0,                          // dwFlags
		0,                          // fInherit (FALSE)
		uintptr(desktopGenericAll), // dwDesiredAccess
	)
	if hDesk == 0 {
		slog.Warn("OpenInputDesktop failed", "error", err.Error())
		return false
	}

	// Attempt to switch. SetThreadDesktop fails if the thread has any
	// windows or hooks on the current desktop, which shouldn't apply to
	// our capture goroutine.
	ret, _, err := procSetThreadDesktop.Call(hDesk)
	if ret == 0 {
		logSetThreadDesktopFailure("switchToInputDesktop", hDesk, err)
		procCloseDesktop.Call(hDesk)
		return false
	}

	// Close the previous desktop handle we opened (if any).
	if c.currentDesktop != 0 {
		procCloseDesktop.Call(c.currentDesktop)
	}
	c.currentDesktop = hDesk

	slog.Info("Switched to input desktop for secure desktop capture",
		"desktop", fmt.Sprintf("0x%X", hDesk))
	return true
}

// getCurrentInputDesktopName returns the name of the currently active input
// desktop without pinning the calling thread or changing any state.
// Intended to be called from StartSession before the capture loop is spawned,
// so the encoder can be chosen based on whether we're starting on a secure
// desktop (Winlogon/lock screen/UAC — cannot be captured by DXGI + hardware
// encoders) vs the normal Default desktop.
//
// Returns the desktop name (e.g. "Default", "Winlogon", "Screen-saver") or
// an empty string on failure (transient Win32 read error).
func getCurrentInputDesktopName() string {
	hDesk, _, _ := procOpenInputDesktop.Call(
		0,                          // dwFlags
		0,                          // fInherit (FALSE)
		uintptr(desktopGenericAll), // dwDesiredAccess
	)
	if hDesk == 0 {
		return ""
	}
	defer procCloseDesktop.Call(hDesk)
	return desktopName(hDesk)
}

// desktopName returns the name of the given desktop handle using
// GetUserObjectInformationW(UOI_NAME). Returns "" on failure; desktopNameErr
// also says why.
func desktopName(hDesk uintptr) string {
	name, _ := desktopNameErr(hDesk)
	return name
}

// desktopNameErr is desktopName keeping the GetUserObjectInformationW error,
// with its Win32 code, when the name cannot be read.
func desktopNameErr(hDesk uintptr) (string, error) {
	var buf [128]uint16
	var needed uint32
	ret, _, errno := procGetUserObjectInformationW.Call(
		hDesk,
		uoiName,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if ret == 0 {
		return "", gdiCallError("GetUserObjectInformationW(UOI_NAME)", errno)
	}
	// Find null terminator
	n := int(needed / 2)
	if n > len(buf) {
		n = len(buf)
	}
	for i := 0; i < n; i++ {
		if buf[i] == 0 {
			n = i
			break
		}
	}
	return syscall.UTF16ToString(buf[:n]), nil
}

// checkDesktopSwitch detects UAC/lock screen transitions that don't trigger
// DXGI_ERROR_ACCESS_LOST. Some Windows versions just stop producing frames
// when the Secure Desktop activates, causing endless timeouts instead of
// ACCESS_LOST. This method periodically checks if the input desktop changed.
//
// When switching TO a Secure Desktop (Winlogon/Screen-saver), DXGI Desktop
// Duplication cannot capture the content — it produces empty frames. We fall
// back to GDI (BitBlt) which can capture the Secure Desktop.
// When switching BACK to Default, we reinit DXGI for GPU-accelerated capture.
//
// Returns true if a desktop switch was detected and capture was reconfigured.
func (c *dxgiCapturer) checkDesktopSwitch() bool {
	if c.closed {
		return false
	}
	// Desktop attachment must be stable across calls in this loop.
	c.pinCaptureThreadLocked()

	now := time.Now()
	if now.Sub(c.lastDesktopCheck) < 500*time.Millisecond {
		return false
	}
	c.lastDesktopCheck = now

	// Get the current thread's desktop name
	threadID, _, _ := procGetCurrentThreadId.Call()
	currentDesk, _, _ := procGetThreadDesktop.Call(threadID)
	if currentDesk == 0 {
		c.logDesktopCheckSkip("GetThreadDesktop returned 0")
		return false
	}
	currentName := desktopName(currentDesk)

	// Open the active input desktop (may be Secure/Winlogon during UAC)
	inputDesk, _, _ := procOpenInputDesktop.Call(0, 0, uintptr(desktopGenericAll))
	if inputDesk == 0 {
		// Can't open input desktop — may lack permission or be in transition.
		// Rate-limited log so the watchdog can correlate.
		c.logDesktopCheckSkip("OpenInputDesktop returned 0 (possible transition)")
		return false
	}
	inputName := desktopName(inputDesk)

	// Empty name from GetUserObjectInformationW is transient — comparing two
	// empty strings would falsely assert "same desktop" and suppress switch
	// detection. Bail out so the watchdog can retry once the names become
	// readable again.
	if currentName == "" || inputName == "" {
		c.logDesktopCheckSkip(fmt.Sprintf("desktop name empty (current=%q input=%q)", currentName, inputName))
		procCloseDesktop.Call(inputDesk)
		return false
	}

	// Compare by name: handle values differ even for the same desktop
	// because OpenInputDesktop returns a new handle each time.
	// Desktop names: "Default" (normal), "Winlogon" (UAC/lock), "Screen-saver".
	if currentName == inputName {
		onSecure := inputName != "" && !strings.EqualFold(inputName, "Default")
		wasSecure := c.secureDesktopFlag.Load()
		c.secureDesktopFlag.Store(onSecure)
		c.gdiNoFrameCount = 0

		// Startup edge-case: if capture starts while already on Winlogon/UAC,
		// there is no "transition" event to trigger fallback. Force GDI now
		// and explicitly re-attach the capture thread to the input desktop so
		// subsequent GetThreadDesktop / GetUserObjectInformationW calls return
		// a consistent name. Without the explicit re-attach, the thread can
		// remain pointed at a stale desktop handle from prepareCaptureThread
		// and checkDesktopSwitch will fail to detect later transitions.
		if onSecure && c.gdiFallback == nil {
			c.releaseDXGI()
			if ret, _, err := procSetThreadDesktop.Call(inputDesk); ret != 0 {
				if c.currentDesktop != 0 && c.currentDesktop != inputDesk {
					procCloseDesktop.Call(c.currentDesktop)
				}
				c.currentDesktop = inputDesk
				inputDesk = 0 // prevent double-close below
			} else {
				// Not fatal for capture: the GDI fallback attaches its own
				// thread to the input desktop (gdiThreadState).
				stdErr := setThreadDesktopError(currentName, inputName, err)
				attrs := []any{"desktop", inputName, "error", stdErr.Error()}
				if code, ok := win32ErrorCode(stdErr); ok {
					attrs = append(attrs, "win32Error", code)
				}
				slog.Warn("SetThreadDesktop failed during secure-desktop startup", attrs...)
			}
			c.setGDIFallbackLocked(c.newGDIFallbackLocked())
			c.desktopSwitchFlag.Store(true)
			slog.Info("Secure desktop active without transition event, using GDI capture",
				"desktop", inputName)
		} else if c.gdiFallback != nil {
			c.settleFallbackLocked(onSecure)
		}
		c.noteDesktopCheckLocked(onSecure, wasSecure)
		if inputDesk != 0 {
			procCloseDesktop.Call(inputDesk)
		}
		return false
	}

	// This thread already failed to follow the input desktop to inputName,
	// and the GDI fallback's own thread followed it instead. Nothing has
	// changed since, so there is nothing to redo: without this check every
	// 500ms tick re-detected the same "change", tore the fallback down and
	// rebuilt it (#9558).
	if gdiAlreadyFollowsInputDesktop(c.gdiFallback != nil, c.gdiFollowsDesktop, inputName, time.Since(c.gdiFollowsSince)) {
		procCloseDesktop.Call(inputDesk)
		return false
	}

	slog.Info("Desktop change detected",
		"from", currentName, "to", inputName)
	c.dxgiRetry.reset() // whatever failed before, this desktop is tried afresh

	// Release current capture resources
	c.releaseDXGI()
	c.closeGDIFallbackLocked()
	c.startedOnFallback = false // the session is told below in any case

	// Switch thread to new desktop
	ret, _, switchErrno := procSetThreadDesktop.Call(inputDesk)
	if ret == 0 {
		procCloseDesktop.Call(inputDesk)
		switchErr := setThreadDesktopError(currentName, inputName, switchErrno)

		// The desktop on screen changed whether or not this thread followed
		// it, so the session layer is told (encoder choice, keyframe), and
		// capture switches to GDI, whose dedicated thread attaches to the
		// input desktop by itself. Before #8434 this branch chose the backend
		// from THIS thread's desktop — the one it was stuck on — and kept
		// capturing a desktop that was not being displayed: BitBlt then
		// failed with ERROR_INVALID_HANDLE (#9558).
		c.desktopSwitchFlag.Store(true)
		c.secureDesktopFlag.Store(isSecureDesktop(inputName))
		c.gdiNoFrameCount = 0
		c.setGDIFallbackLocked(c.newGDIFallbackLocked())
		c.gdiFollowsDesktop = inputName
		c.gdiFollowsSince = time.Now()

		attrs := []any{"from", currentName, "to", inputName, "error", switchErr.Error()}
		if code, ok := win32ErrorCode(switchErr); ok {
			attrs = append(attrs, "win32Error", code)
		}
		slog.Warn("SetThreadDesktop failed during desktop switch; GDI capture thread will attach to the input desktop", attrs...)
		return true
	}

	if c.currentDesktop != 0 {
		procCloseDesktop.Call(c.currentDesktop)
	}
	c.currentDesktop = inputDesk

	// Signal desktop switch to the session layer
	c.desktopSwitchFlag.Store(true)

	if strings.EqualFold(inputName, "Default") {
		// Returning to normal desktop: use DXGI for GPU-accelerated capture.
		c.secureDesktopFlag.Store(false)
		c.gdiNoFrameCount = 0
		slog.Info("Switched back to Default desktop, reinitializing DXGI")
		if err := c.startDXGILocked(); err != nil {
			slog.Warn("DXGI reinit failed after desktop switch", "error", err.Error())
			c.switchToGDI()
		}
	} else {
		// Secure Desktop (Winlogon, Screen-saver): use GDI. DXGI captures
		// partial/filtered content for UAC dialogs (blank white rectangles).
		// GDI BitBlt captures the full composed output.
		c.secureDesktopFlag.Store(true)
		slog.Info("Switched to Secure Desktop, using GDI capture",
			"desktop", inputName)
		c.setGDIFallbackLocked(c.newGDIFallbackLocked())
		c.gdiNoFrameCount = 0
	}
	return true
}

// tryLeaveGDIFallbackLocked re-initialises DXGI while the GDI fallback keeps
// delivering frames, and drops the fallback only once DXGI works: closing it
// first stopped and rebuilt its capture thread on every failed attempt.
// Attempts are paced and logged by c.dxgiRetry (#12624). It reports whether
// DXGI is back. Caller holds c.mu.
func (c *dxgiCapturer) tryLeaveGDIFallbackLocked(now time.Time) bool {
	gen := captureHealth.releaseGeneration()
	if !c.dxgiRetry.due(now, gen) {
		return false
	}
	if err := c.startDXGILocked(); err != nil {
		warn := c.dxgiRetry.failed(now, gen)
		if c.lastDuplication != duplicationOK &&
			captureHealth.noteDuplicationFailed(c, c.config.DisplayIndex, c.lastDuplication, c.dxgiRetry.failures) {
			return false // the leak Warn replaces the streak Warn
		}
		if warn {
			slog.Warn("DXGI reinit keeps failing while leaving fallback mode; staying on GDI and retrying less often",
				"error", err.Error(), "failures", c.dxgiRetry.failures, "display", c.config.DisplayIndex,
				"nextRetry", dxgiRetryDelay(c.dxgiRetry.failures).String())
		} else {
			slog.Debug("DXGI reinit failed while leaving fallback mode",
				"error", err.Error(), "failures", c.dxgiRetry.failures)
		}
		return false
	}
	c.closeGDIFallbackLocked()
	if n := c.dxgiRetry.reset(); n > 0 {
		slog.Info("DXGI capture recovered from GDI fallback", "display", c.config.DisplayIndex, "failedAttempts", n)
	}
	// The D3D11 device is new: captureLoopTicker binds the encoder to it when it
	// hands over to the DXGI loop. That is no desktop switch, which would
	// release held input (notePictureOriginLocked).
	return true
}

// followFallbackDisplayLocked rebuilds the fallback when its display moved,
// changed size or was unplugged. It runs on every desktop check, also while
// the next DXGI attempt has to wait. Caller holds c.mu.
func (c *dxgiCapturer) followFallbackDisplayLocked() {
	next := c.newGDIFallbackLocked() // holds nothing until its first capture
	if next.region == c.gdiFallback.region {
		return
	}
	c.closeGDIFallbackLocked()
	c.setGDIFallbackLocked(next)
	c.gdiNoFrameCount = 0
}

// errSecureDesktopShown is why a capturer starts on the GDI fallback although
// nobody tried DXGI.
var errSecureDesktopShown = errors.New("a secure desktop is shown")

// onSecureDesktop is a variable for tests.
var onSecureDesktop = OnSecureInputDesktop

// noteDesktopCheckLocked tells the session what a desktop check found, if it
// has to know. The start on the fallback counts for one check only: each signal
// releases held input. Caller holds c.mu.
func (c *dxgiCapturer) noteDesktopCheckLocked(onSecure, wasSecure bool) {
	if desktopCheckSignals(onSecure, wasSecure, c.startedOnFallback) {
		c.desktopSwitchFlag.Store(true)
	}
	c.startedOnFallback = false
}

// settleFallbackLocked brings an active fallback in line with the desktop the
// capture thread is on, once per desktop check. Caller holds c.mu.
func (c *dxgiCapturer) settleFallbackLocked(onSecure bool) {
	if onSecure {
		if !c.gdiFallback.region.Empty() {
			// The fallback was built for the normal desktop. A secure desktop
			// is captured from the origin.
			c.closeGDIFallbackLocked()
			c.setGDIFallbackLocked(c.newGDIFallbackLocked())
		}
		return
	}
	// Recover DXGI if we're back on Default but still in fallback mode.
	if !c.tryLeaveGDIFallbackLocked(time.Now()) {
		c.followFallbackDisplayLocked()
	}
}

func (c *dxgiCapturer) switchToGDI() {
	c.releaseDXGI()
	c.closeGDIFallbackLocked()
	c.setGDIFallbackLocked(c.newGDIFallbackLocked())
	c.gdiNoFrameCount = 0
	slog.Info("Switched to GDI screen capture fallback")
}

// switchThreadToInputDesktop is a standalone helper that attaches the calling
// OS thread to the currently active input desktop. Unlike switchToInputDesktop
// (which is a method on dxgiCapturer and manages capturer state), this is safe
// to call from any goroutine without affecting capturer bookkeeping.
//
// The caller MUST have called runtime.LockOSThread() first, because
// SetThreadDesktop is per-OS-thread. The desktop handle is left open and owned
// by nothing: it becomes the thread's current desktop, and CloseDesktop refuses
// a handle that is still a thread's desktop. Each call therefore leaves one
// handle open. The DXGI capturer's constructor, which runs once per standalone
// capture, uses runInitOnInputDesktop instead, which hands the handle to the
// capturer to close (#14648).
func switchThreadToInputDesktop() bool {
	hDesk, _, err := procOpenInputDesktop.Call(
		0,                          // dwFlags
		0,                          // fInherit (FALSE)
		uintptr(desktopGenericAll), // dwDesiredAccess
	)
	if hDesk == 0 {
		slog.Debug("switchThreadToInputDesktop: OpenInputDesktop failed", "error", err.Error())
		return false
	}
	ret, _, err := procSetThreadDesktop.Call(hDesk)
	if ret == 0 {
		logSetThreadDesktopFailure("switchThreadToInputDesktop", hDesk, err)
		procCloseDesktop.Call(hDesk)
		return false
	}
	slog.Info("Attached thread to input desktop", "desktop", fmt.Sprintf("0x%X", hDesk))
	return true
}

// ConsumeDesktopSwitch implements DesktopSwitchNotifier.
func (c *dxgiCapturer) ConsumeDesktopSwitch() bool {
	return c.desktopSwitchFlag.CompareAndSwap(true, false)
}

// OnSecureDesktop implements DesktopSwitchNotifier.
func (c *dxgiCapturer) OnSecureDesktop() bool {
	return c.secureDesktopFlag.Load()
}

// logDesktopCheckSkip emits a rate-limited warning when checkDesktopSwitch
// bails out before doing its comparison. Surfaces transitional Win32
// failures (empty names, OpenInputDesktop returning 0) so the no-video
// watchdog can be correlated to a root cause.
func (c *dxgiCapturer) logDesktopCheckSkip(reason string) {
	if time.Since(c.lastDesktopSkipLog) < 5*time.Second {
		return
	}
	c.lastDesktopSkipLog = time.Now()
	slog.Warn("checkDesktopSwitch skipped", "reason", reason)
}

// ForceReattach tears down the current capture backend, re-reads the current
// thread desktop, and re-initializes DXGI (or GDI on secure desktops). It is
// the recovery path used by the capture-loop watchdog when video output has
// stalled — typically the silent "user logged in" case where OpenInputDesktop
// or GetUserObjectInformationW returns empty names and the normal
// checkDesktopSwitch path cannot detect the transition.
//
// MUST be called from the pinned capture goroutine: it relies on the OS
// thread already being locked and desktop-attached (e.g. by the watchdog
// calling switchThreadToInputDesktop before this method). It takes c.mu: a
// screenshot may be capturing on another thread, and two unlocked initDXGI
// calls can leave a duplication nothing releases (#12624).
func (c *dxgiCapturer) ForceReattach() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.dxgiRetry.reset()
	c.releaseDXGI()
	c.closeGDIFallbackLocked()
	c.gdiNoFrameCount = 0
	c.consecutiveFailures = 0

	// Re-read the current thread desktop after the caller's
	// switchThreadToInputDesktop() has run.
	threadID, _, _ := procGetCurrentThreadId.Call()
	currentDesk, _, _ := procGetThreadDesktop.Call(threadID)
	currentName := desktopName(currentDesk)
	onSecure := isSecureDesktop(currentName)

	c.secureDesktopFlag.Store(onSecure)
	c.desktopSwitchFlag.Store(true)
	c.startedOnFallback = false

	if onSecure {
		c.setGDIFallbackLocked(c.newGDIFallbackLocked())
		slog.Warn("ForceReattach: on secure desktop, using GDI",
			"desktop", currentName)
		return
	}

	if err := c.startDXGILocked(); err != nil {
		slog.Warn("ForceReattach: initDXGI failed, falling back to GDI",
			"desktop", currentName, "error", err.Error())
		c.switchToGDI()
		return
	}
	slog.Info("ForceReattach: re-initialized DXGI", "desktop", currentName)
}

// newGDIFallbackLocked builds the GDI fallback for the desktop and display
// capture is on now; gdiFallbackRegion decides what it captures. Set
// secureDesktopFlag before calling it. While DXGI keeps failing on the normal
// desktop, followFallbackDisplayLocked compares it with the active one, which
// is how the fallback follows a display that moves, changes size or is unplugged.
// Caller holds c.mu (or is the constructor).
func (c *dxgiCapturer) newGDIFallbackLocked() *gdiCapturer {
	region, err := gdiFallbackRegion(c.secureDesktopFlag.Load(), c.config.DisplayIndex, c.listMonitorsForFallback)
	if err != nil && time.Since(c.lastRegionLog) >= 30*time.Second {
		c.lastRegionLog = time.Now()
		slog.Warn("GDI fallback cannot find the selected display; capturing the main display",
			"display", c.config.DisplayIndex, "error", err.Error())
	}
	return &gdiCapturer{config: c.config, region: region}
}

// listMonitorsForFallback is ListMonitors, except that the output initDXGI last
// selected is asked for its rectangle directly while its monitor is still
// there. ListMonitors needs a D3D11 device, which can be the very thing that
// failed.
func (c *dxgiCapturer) listMonitorsForFallback() ([]MonitorInfo, error) {
	if c.outputMonitor != 0 {
		if r, ok := monitorRect(c.outputMonitor); ok {
			return []MonitorInfo{{Index: c.config.DisplayIndex, X: r.Min.X, Y: r.Min.Y, Width: r.Dx(), Height: r.Dy()}}, nil
		}
	}
	if c.listMonitors != nil {
		return c.listMonitors()
	}
	return ListMonitors()
}

// GDIFallbackOrigin implements gdiFallbackOriginReporter.
func (c *dxgiCapturer) GDIFallbackOrigin() (origin image.Point, active bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gdiFallback == nil {
		return image.Point{}, false
	}
	return c.gdiFallback.region.Min, true
}

var _ gdiFallbackOriginReporter = (*dxgiCapturer)(nil)

// notePictureOriginLocked records where a new capture source starts. A source
// at another origin than the one before it is signalled as a desktop switch, so
// the session sets the input offset again even if the source never delivers a
// frame. An unchanged origin signals nothing: a switch releases held input, and
// a failing GPU can recover twice a second. Caller holds c.mu (or is the
// constructor).
func (c *dxgiCapturer) notePictureOriginLocked(at image.Point) {
	if c.origin.moved(at) {
		c.desktopSwitchFlag.Store(true)
	}
}

// setGDIFallbackLocked is the one way gdiFallback is assigned: it also
// publishes the capturer for CaptureWarning's lock-free read and records its
// origin. Caller holds c.mu (or is the constructor).
func (c *dxgiCapturer) setGDIFallbackLocked(g *gdiCapturer) {
	c.gdiFallback = g
	c.gdiFallbackView.Store(g)
	if g != nil {
		c.notePictureOriginLocked(g.region.Min)
	}
}

// closeGDIFallbackLocked stops and drops the GDI fallback, if any. It must be
// Close, not just a handle release: the fallback owns a locked OS thread
// (lockedThread), and dropping it without Close strands that thread until the
// GC safety net notices. Caller holds c.mu (or is the capture goroutine).
func (c *dxgiCapturer) closeGDIFallbackLocked() {
	if c.gdiFallback != nil {
		_ = c.gdiFallback.Close()
		c.setGDIFallbackLocked(nil)
	}
	c.gdiFollowsDesktop = ""
}

// logSetThreadDesktopFailure logs a failed SetThreadDesktop with its Win32
// code and the desktop names on both sides (#8434). Before, these failures
// were logged at Debug with no code, which is why #9558's log could say the
// switch failed but not why.
//
// A failure while the thread is already on the target desktop is the benign
// case the old Debug line was written for, and stays at Debug.
func logSetThreadDesktopFailure(where string, target uintptr, errno error) {
	threadID, _, _ := procGetCurrentThreadId.Call()
	current, _, _ := procGetThreadDesktop.Call(threadID)
	from, to := desktopName(current), desktopName(target)
	err := setThreadDesktopError(from, to, errno)
	attrs := []any{"where", where, "from", from, "to", to, "error", err.Error()}
	if code, ok := win32ErrorCode(err); ok {
		attrs = append(attrs, "win32Error", code)
	}
	if from != "" && strings.EqualFold(from, to) {
		slog.Debug("SetThreadDesktop failed (thread is already on the input desktop)", attrs...)
		return
	}
	slog.Warn("SetThreadDesktop failed", attrs...)
}
