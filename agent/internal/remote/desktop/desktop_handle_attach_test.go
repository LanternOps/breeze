package desktop

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"testing"
)

// No build tag: see desktop_handle_attach.go. dxgi_desktop_handle_windows_test.go
// drives the real capturer constructor and Close with the same fake.

// fakeDesktops models the calling thread's desktop and the process's open
// desktop handles. Like CloseDesktop, closeDesktop refuses (ERROR_BUSY) a
// handle the thread is still on, and it refuses a handle that is not open.
// Real CloseDesktop refuses a handle any thread of the process is on; one
// thread is enough here because the code under test runs on one locked thread.
type fakeDesktops struct {
	initial uintptr          // the thread's desktop before any attach; never opened here
	thread  uintptr          // the thread's current desktop
	open    map[uintptr]bool // handles opened by openInputDesktop and not yet closed
	next    uintptr

	opens, closes, refusedCloses int

	openErr    error // openInputDesktop fails with this
	setErr     error // setThreadDesktop fails with this (every call)
	restoreErr error // setThreadDesktop back to initial fails with this
	noThread   bool  // threadDesktop returns 0
	closeErr   error // closeDesktop fails with this (handle stays open)
}

func newFakeDesktops() *fakeDesktops {
	return &fakeDesktops{initial: 0x10, thread: 0x10, open: map[uintptr]bool{}, next: 0x100}
}

func (f *fakeDesktops) openInputDesktop() (uintptr, error) {
	if f.openErr != nil {
		return 0, f.openErr
	}
	f.next += 4
	f.open[f.next] = true
	f.opens++
	return f.next, nil
}

func (f *fakeDesktops) setThreadDesktop(desk uintptr) error {
	if f.setErr != nil {
		return f.setErr
	}
	if desk == f.initial && f.restoreErr != nil {
		return f.restoreErr
	}
	if desk != f.initial && !f.open[desk] {
		return syscall.Errno(errInvalidHandle)
	}
	f.thread = desk
	return nil
}

func (f *fakeDesktops) threadDesktop() uintptr {
	if f.noThread {
		return 0
	}
	return f.thread
}

func (f *fakeDesktops) closeDesktop(desk uintptr) error {
	if f.closeErr != nil {
		f.refusedCloses++
		return f.closeErr
	}
	if !f.open[desk] || desk == f.thread {
		f.refusedCloses++
		return syscall.Errno(errBusy)
	}
	delete(f.open, desk)
	f.closes++
	return nil
}

func (f *fakeDesktops) leaked() int { return len(f.open) }

// initAndRelease is one capturer lifetime as newDXGICapturer and Close run
// it: runInitOnInputDesktop around the init, then Close's closeDesktopHandle
// on the handle the capturer took.
func initAndRelease(f *fakeDesktops, init func()) inputDesktopInit {
	res := runInitOnInputDesktop(f, init)
	if res.owned != 0 {
		_ = f.closeDesktop(res.owned)
	}
	return res
}

func TestInitDesktopAttachBalancesOpensAndClosesAcrossCaptures(t *testing.T) {
	f := newFakeDesktops()
	const captures = 50
	for range captures {
		initAndRelease(f, func() {})
	}
	if f.opens != captures {
		t.Fatalf("opens = %d, want %d", f.opens, captures)
	}
	if f.closes != f.opens || f.leaked() != 0 {
		t.Fatalf("after %d captures: %d opened, %d closed, %d still open; want every handle closed",
			captures, f.opens, f.closes, f.leaked())
	}
	if f.refusedCloses != 0 {
		t.Errorf("%d CloseDesktop calls were refused (handle still a thread's desktop)", f.refusedCloses)
	}
	if f.thread != f.initial {
		t.Errorf("thread left on desktop 0x%X, want it back on 0x%X", f.thread, f.initial)
	}
}

// init runs while the thread is on the input desktop it opened, and the
// handle is handed over open, for the capturer to close.
func TestInitDesktopAttachRunsInitOnInputDesktop(t *testing.T) {
	f := newFakeDesktops()
	var during uintptr
	res := runInitOnInputDesktop(f, func() { during = f.thread })
	if res.attachErr != nil || res.detachErr != nil {
		t.Fatalf("attachErr %v, detachErr %v", res.attachErr, res.detachErr)
	}
	if during == f.initial || during != res.owned {
		t.Fatalf("init ran on 0x%X, owned 0x%X; want init on the owned input desktop", during, res.owned)
	}
	if !f.open[res.owned] {
		t.Fatal("the handle was closed before the capturer took it")
	}
	if f.thread != f.initial {
		t.Fatalf("thread on 0x%X after init, want 0x%X", f.thread, f.initial)
	}
}

// The constructor always ran initDXGI, attached or not; it still does.
func TestInitDesktopAttachFailureStillRunsInit(t *testing.T) {
	f := newFakeDesktops()
	f.openErr = syscall.Errno(errAccessDenied)
	ran := false
	res := initAndRelease(f, func() { ran = true })
	if !ran {
		t.Fatal("init did not run after a failed attach")
	}
	if res.owned != 0 || res.attachErr == nil || res.detachErr != nil {
		t.Fatalf("got owned 0x%X attachErr %v detachErr %v; want (0, error, nil)", res.owned, res.attachErr, res.detachErr)
	}
	if f.thread != f.initial || f.leaked() != 0 {
		t.Fatalf("thread 0x%X, %d open; want untouched", f.thread, f.leaked())
	}
}

// The thread is on the input desktop between attach and detach: that is the
// window initDXGI runs in.
func TestInitDesktopAttachHoldsInputDesktopUntilDetach(t *testing.T) {
	f := newFakeDesktops()
	a, err := attachInputDesktopForInit(f)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	if f.thread == f.initial || !f.open[f.thread] {
		t.Fatalf("thread on 0x%X during init, want the opened input desktop", f.thread)
	}
	held := f.thread
	owned, err := a.detach()
	if err != nil {
		t.Fatalf("detach: %v", err)
	}
	if owned != held {
		t.Fatalf("detach handed over 0x%X, want the input desktop handle 0x%X", owned, held)
	}
	if !f.open[owned] {
		t.Fatal("detach closed the handle; the capturer owns it until Close")
	}
}

func TestInitDesktopAttachOpenFailureLeavesNothingOpen(t *testing.T) {
	f := newFakeDesktops()
	f.openErr = syscall.Errno(errAccessDenied)
	a, err := attachInputDesktopForInit(f)
	if err == nil || !strings.Contains(err.Error(), "OpenInputDesktop") {
		t.Fatalf("err = %v, want an OpenInputDesktop error", err)
	}
	owned, derr := a.detach()
	if owned != 0 || derr != nil {
		t.Fatalf("inert detach = (0x%X, %v), want (0, nil)", owned, derr)
	}
	if f.thread != f.initial || f.leaked() != 0 {
		t.Fatalf("thread 0x%X, %d open; want untouched", f.thread, f.leaked())
	}
}

func TestInitDesktopAttachSetFailureClosesTheHandle(t *testing.T) {
	f := newFakeDesktops()
	f.setErr = syscall.Errno(errBusy)
	a, err := attachInputDesktopForInit(f)
	if err == nil || !errors.Is(err, syscall.Errno(errBusy)) {
		t.Fatalf("err = %v, want it to wrap ERROR_BUSY", err)
	}
	if owned, _ := a.detach(); owned != 0 {
		t.Fatalf("detach after a failed attach handed over 0x%X", owned)
	}
	if f.opens != 1 || f.closes != 1 || f.leaked() != 0 || f.thread != f.initial {
		t.Fatalf("opens %d closes %d open %d thread 0x%X; want the failed attach fully undone",
			f.opens, f.closes, f.leaked(), f.thread)
	}
}

// When the thread cannot be moved back, it stays on the input desktop (the
// behaviour before #14648) and the capturer still takes the handle: Close's
// CloseDesktop is then refused, which costs that one handle and nothing else.
func TestInitDesktopAttachRestoreFailureReportsAndHandsOver(t *testing.T) {
	f := newFakeDesktops()
	f.restoreErr = syscall.Errno(errBusy)
	a, err := attachInputDesktopForInit(f)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	held := f.thread
	owned, err := a.detach()
	if err == nil || !errors.Is(err, syscall.Errno(errBusy)) {
		t.Fatalf("detach err = %v, want it to wrap ERROR_BUSY", err)
	}
	if owned != held || f.thread != held {
		t.Fatalf("owned 0x%X thread 0x%X, want both 0x%X", owned, f.thread, held)
	}
	cerr := f.closeDesktop(owned)
	if cerr == nil || !desktopCloseRefusedInUse(cerr) {
		t.Fatalf("closing the handle the thread is still on: %v, want the in-use refusal", cerr)
	}
	if f.leaked() != 1 {
		t.Fatalf("%d handles open, want exactly the one the thread is on", f.leaked())
	}
}

func TestInitDesktopAttachUnknownPreviousDesktopStaysAttached(t *testing.T) {
	f := newFakeDesktops()
	f.noThread = true
	a, err := attachInputDesktopForInit(f)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	held := f.thread
	owned, err := a.detach()
	if err == nil {
		t.Fatal("detach with no previous desktop returned no error")
	}
	if owned != held || f.thread != held {
		t.Fatalf("owned 0x%X thread 0x%X, want both 0x%X", owned, f.thread, held)
	}
}

// A failed attach whose cleanup close also fails reports both.
func TestInitDesktopAttachSetAndCloseFailureReportsBoth(t *testing.T) {
	f := newFakeDesktops()
	f.setErr = syscall.Errno(errAccessDenied)
	f.closeErr = syscall.Errno(errInvalidHandle)
	_, err := attachInputDesktopForInit(f)
	if !errors.Is(err, syscall.Errno(errAccessDenied)) || !errors.Is(err, syscall.Errno(errInvalidHandle)) {
		t.Fatalf("err = %v, want both the SetThreadDesktop and the CloseDesktop failure", err)
	}
	if !strings.Contains(err.Error(), "CloseDesktop after the failed attach") {
		t.Fatalf("err = %q, want it to name the cleanup close", err)
	}
}

func TestDesktopCloseRefusedInUse(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{syscall.Errno(errBusy), true},
		{fmt.Errorf("wrapped: %w", syscall.Errno(errBusy)), true},
		{syscall.Errno(errInvalidHandle), false},
		{syscall.Errno(errAccessDenied), false},
		{nil, false},
	} {
		if got := desktopCloseRefusedInUse(tc.err); got != tc.want {
			t.Errorf("desktopCloseRefusedInUse(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
