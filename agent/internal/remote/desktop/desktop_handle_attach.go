package desktop

import (
	"errors"
	"fmt"
	"runtime"
	"syscall"
)

// Who owns the input-desktop handle the DXGI capturer opens while it
// initialises (#14648).
//
// No build tag: the callers are Windows-only, and remote/desktop is not
// executed by any Windows CI job, so the ownership rule is written over a seam
// (desktopCalls) and asserted with a fake on every platform.
//
// The DXGI capturer's constructor (newDXGICapturer) must run initDXGI on a
// thread attached to the input desktop: DuplicateOutput binds to the calling
// thread's desktop. The attach is scoped to the init. Once initDXGI returns,
// the thread goes back to the desktop it was on, and the handle, now on no
// thread, belongs to the capturer as currentDesktop, which Close releases
// through closeDesktopHandle.
//
// The handle cannot simply stay attached and be closed later: CloseDesktop
// refuses a handle that is still some thread's desktop. The standalone
// screenshot and computer-action paths build one capturer per capture, so an
// attach left in place costs one Desktop handle per capture.

// desktopCalls is the Win32 desktop API the init attach uses. Windows wires the
// real calls (win32DesktopCalls); tests use a fake that refuses to close a
// handle a thread is still on, as CloseDesktop does.
type desktopCalls interface {
	// openInputDesktop is OpenInputDesktop. It returns 0 and the error on
	// failure.
	openInputDesktop() (uintptr, error)
	// setThreadDesktop is SetThreadDesktop for the calling thread.
	setThreadDesktop(desk uintptr) error
	// threadDesktop is GetThreadDesktop(GetCurrentThreadId()). The handle it
	// returns is borrowed and is never closed by the caller. 0 on failure.
	threadDesktop() uintptr
	// closeDesktop is CloseDesktop.
	closeDesktop(desk uintptr) error
}

// initDesktopAttach is the calling thread's attach to the input desktop for
// the duration of a capturer's init. The caller holds runtime.LockOSThread from
// before attachInputDesktopForInit until after detach, because
// SetThreadDesktop is per OS thread.
type initDesktopAttach struct {
	calls desktopCalls
	desk  uintptr // opened by OpenInputDesktop; 0 when the attach failed
	prev  uintptr // the thread's desktop before the attach; borrowed, never closed
}

// attachInputDesktopForInit opens the input desktop and makes it the calling
// thread's desktop. On failure the thread stays where it was, the opened
// handle (if any) is closed, and the returned attach is inert (its detach does
// nothing).
func attachInputDesktopForInit(calls desktopCalls) (initDesktopAttach, error) {
	prev := calls.threadDesktop()
	desk, err := calls.openInputDesktop()
	if desk == 0 {
		return initDesktopAttach{}, fmt.Errorf("OpenInputDesktop: %w", err)
	}
	if err := calls.setThreadDesktop(desk); err != nil {
		err = fmt.Errorf("SetThreadDesktop: %w", err)
		// The thread never moved, so this close is expected to succeed; if it
		// does not, say so, because the handle is then left open.
		if cerr := calls.closeDesktop(desk); cerr != nil {
			err = errors.Join(err, fmt.Errorf("CloseDesktop after the failed attach: %w", cerr))
		}
		return initDesktopAttach{}, err
	}
	return initDesktopAttach{calls: calls, desk: desk, prev: prev}, nil
}

// detach moves the thread back to the desktop it was on before the attach and
// hands over the input desktop handle, which the caller now owns and closes
// when it is done with it. With no thread on the handle, that close succeeds.
//
// If the thread cannot be moved back, it stays on the input desktop and the
// handle is still handed over, with the error: closing it is then refused while
// the thread is on it, which costs that one handle and nothing else. An inert
// attach (the attach failed) returns (0, nil).
func (a initDesktopAttach) detach() (owned uintptr, err error) {
	if a.desk == 0 {
		return 0, nil
	}
	if a.prev == 0 {
		return a.desk, errors.New("the thread's previous desktop is unknown (GetThreadDesktop returned 0)")
	}
	if err := a.calls.setThreadDesktop(a.prev); err != nil {
		return a.desk, fmt.Errorf("SetThreadDesktop back to the previous desktop: %w", err)
	}
	return a.desk, nil
}

// inputDesktopInit is what runInitOnInputDesktop reports.
type inputDesktopInit struct {
	// owned is the input desktop handle the init ran on, now the caller's to
	// close; 0 when the attach failed.
	owned uintptr
	// attachErr is why the thread could not be attached; init still ran, on
	// whatever desktop the thread was already on.
	attachErr error
	// detachErr is why the thread could not be moved back off owned. The
	// thread then stays on it and closing owned is refused.
	detachErr error
}

// runInitOnInputDesktop runs init on one locked OS thread attached to the input
// desktop, then moves the thread back to the desktop it was on and hands the
// handle to the caller. init runs whether or not the attach succeeded, as the
// constructor always did.
func runInitOnInputDesktop(calls desktopCalls, init func()) inputDesktopInit {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	attach, attachErr := attachInputDesktopForInit(calls)
	init()
	owned, detachErr := attach.detach()
	return inputDesktopInit{owned: owned, attachErr: attachErr, detachErr: detachErr}
}

// desktopCloseRefusedInUse reports whether a CloseDesktop failure is the
// refusal for a handle that is still some thread's desktop (ERROR_BUSY). That
// refusal is expected for a handle a desktop switch attached the live capture
// thread to; any other failure is not.
func desktopCloseRefusedInUse(err error) bool {
	return errors.Is(err, syscall.Errno(errBusy))
}
