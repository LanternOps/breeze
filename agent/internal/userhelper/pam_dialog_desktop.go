package userhelper

import (
	"errors"
	"fmt"
	"runtime/debug"
	"syscall"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// pamDesktopOps isolates the per-thread desktop lifecycle from the Win32
// syscalls so thread ownership, failure propagation, restore and handle
// ownership can be tested on every development platform.
type pamDesktopOps interface {
	// RunOnFreshThread runs fn to completion on a newly created OS thread
	// that has never run other code, and returns once fn has returned and
	// the thread has ended. SetThreadDesktop fails with ERROR_BUSY on a thread
	// that owns windows or hooks, and a pooled Go thread may have hosted a
	// window or MessageBox before (#3177), so the input-desktop attach must
	// not run on one. fn must not panic; runOnInputDesktop recovers its own.
	RunOnFreshThread(fn func()) error
	CurrentThreadDesktop() (uintptr, error)
	OpenInputDesktop() (uintptr, error)
	DesktopName(handle uintptr) (string, error)
	SetThreadDesktop(handle uintptr) error
	CloseDesktop(handle uintptr) error
}

// showPamDialogOnInputDesktop shows the PAM dialog on the desktop that has
// input now (the secure desktop while a UAC prompt is up). A dialog that
// cannot be put there is not shown anywhere else: the error is returned for
// the caller to report (#3177). A dialog drawn on the helper's own desktop
// would sit hidden behind the secure desktop until the UAC prompt closed. An
// error from show is returned the same way, without show's result.
func showPamDialogOnInputDesktop(ops pamDesktopOps, show func(inputDesktopName string) (ipc.PamDialogResult, error)) (ipc.PamDialogResult, error) {
	var (
		result  ipc.PamDialogResult
		showErr error
	)
	if err := runOnInputDesktop(ops, func(name string) { result, showErr = show(name) }); err != nil {
		return ipc.PamDialogResult{}, err
	}
	if showErr != nil {
		log.Error("pam: elevation dialog failed", "error", showErr.Error())
		return ipc.PamDialogResult{}, showErr
	}
	return result, nil
}

// runOnInputDesktop runs show on a fresh OS thread attached to the desktop
// that has input now, restoring the thread's original desktop after. When
// the input desktop cannot be attached, show does not run and the error is
// returned; it is also logged with the Win32 error. A panic in show is
// re-raised on the caller after the desktop has been restored.
func runOnInputDesktop(ops pamDesktopOps, show func(inputDesktopName string)) error {
	var (
		attachErr   error
		stillOnDesk uintptr
		panicked    bool
		panicVal    any
	)
	threadErr := ops.RunOnFreshThread(func() {
		defer func() {
			if r := recover(); r != nil {
				// Re-raised on the caller's goroutine below, which loses this
				// stack; record it here.
				log.Error("pam: dialog panicked on the input-desktop thread",
					"panic", fmt.Sprintf("%v", r), "stack", string(debug.Stack()))
				panicked, panicVal = true, r
			}
		}()
		attachErr = attachShowRestore(ops, show, &stillOnDesk)
	})
	if threadErr != nil {
		err := fmt.Errorf("start a fresh thread for the input desktop: %w", threadErr)
		log.Error("pam: dialog not shown", "error", err.Error())
		return err
	}
	if stillOnDesk != 0 {
		// The thread could not leave the input desktop. CloseDesktop refuses
		// a handle that a live thread is on, so the thread's end had to come
		// first; RunOnFreshThread returned, so the handle can go now. Should
		// the thread be stuck in its exit, the close is refused and logged.
		closePamDesktop(ops, stillOnDesk)
	}
	if panicked {
		panic(panicVal)
	}
	return attachErr
}

// attachShowRestore is the body of runOnInputDesktop; it runs on the fresh
// thread. It returns nil once show has run. When the thread cannot be moved
// back off the input desktop, stillOnDesk gets that desktop's handle for the
// caller to close after the thread has ended. It is a pointer and not a
// result because it must also survive a panic in show.
func attachShowRestore(ops pamDesktopOps, show func(inputDesktopName string), stillOnDesk *uintptr) error {
	fail := func(err error) error {
		log.Error("pam: dialog not shown: could not attach to the active input desktop", "error", err.Error())
		return err
	}

	originalDesktop, err := ops.CurrentThreadDesktop()
	if err != nil || originalDesktop == 0 {
		return fail(fmt.Errorf("current thread desktop unavailable: %w", pamDesktopError(err)))
	}

	inputDesktop, err := ops.OpenInputDesktop()
	if err != nil || inputDesktop == 0 {
		return fail(fmt.Errorf("active input desktop unavailable: %w", pamDesktopError(err)))
	}

	inputDesktopName, err := ops.DesktopName(inputDesktop)
	if err != nil || inputDesktopName == "" {
		closePamDesktop(ops, inputDesktop)
		return fail(fmt.Errorf("active input desktop name unavailable: %w", pamDesktopError(err)))
	}

	if err := ops.SetThreadDesktop(inputDesktop); err != nil {
		closePamDesktop(ops, inputDesktop)
		return fail(fmt.Errorf("attach dialog thread to input desktop %q: %w", inputDesktopName, err))
	}

	// Register restoration only after the switch succeeds. It also runs if the
	// dialog panics. The input handle is safe to close only after this thread
	// is no longer attached to it.
	defer func() {
		if err := ops.SetThreadDesktop(originalDesktop); err != nil {
			// The thread exits when this function returns and is never reused,
			// so a failed restore cannot leave other code on the secure
			// desktop. The handle cannot be closed while this thread is on it.
			log.Error("pam: failed to restore original thread desktop; closing the input handle after the thread ends",
				"desktop", inputDesktopName, "error", err.Error())
			*stillOnDesk = inputDesktop
			return
		}
		closePamDesktop(ops, inputDesktop)
	}()

	show(inputDesktopName)
	return nil
}

func closePamDesktop(ops pamDesktopOps, handle uintptr) {
	if err := ops.CloseDesktop(handle); err != nil {
		log.Warn("pam: failed to close input desktop handle", "error", err.Error())
	}
}

var errPamDesktopUnknown = errors.New("unknown error")

// pamDesktopError stands in for a missing error: a desktop call that
// returned a zero handle or empty name without one.
func pamDesktopError(err error) error {
	if err == nil {
		return errPamDesktopUnknown
	}
	return err
}

// pamWin32Error names the failed Win32 call and, when callErr is an errno,
// its number ("SetThreadDesktop: The requested resource is in use. (Win32
// error 170)"), so a field log identifies the failure without translating a
// localized message. The errno stays wrapped for errors.Is.
func pamWin32Error(op string, callErr error) error {
	if errno, ok := errors.AsType[syscall.Errno](callErr); ok {
		if errno == 0 {
			// Some calls fail without setting the last error; its text would
			// read "The operation completed successfully."
			return fmt.Errorf("%s: failed with no Win32 error recorded", op)
		}
		return fmt.Errorf("%s: %w (Win32 error %d)", op, callErr, uint32(errno))
	}
	return fmt.Errorf("%s: %w", op, pamDesktopError(callErr))
}
