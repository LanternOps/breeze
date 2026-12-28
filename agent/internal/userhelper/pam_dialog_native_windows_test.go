//go:build windows

package userhelper

import (
	"context"
	"errors"
	"runtime"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// The native half of the elevation dialog (#3177). Everything else about it is
// tested through fakes that only pretend to be a thread, so these run the real
// Win32 calls. They need a window station, not a visible desktop.

var (
	procPamTestCreateDesktopW = pamDialogUser32.NewProc("CreateDesktopW")
	procPamTestPeekMessageW   = pamDialogUser32.NewProc("PeekMessageW")
	procPamTestOpenThread     = pamDialogKernel32.NewProc("OpenThread")
)

func pamTestThreadID() uintptr {
	id, _, _ := procPamGetCurrentThreadID.Call()
	return id
}

func pamTestQuitQueued() bool {
	const wmQuit, pmRemove = 0x0012, 0x0001
	var msg pamMsg
	for {
		r, _, _ := procPamTestPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, pmRemove)
		if uint32(r) == 0 {
			return false
		}
		if msg.message == wmQuit {
			return true
		}
	}
}

// Each call gets a thread of its own that has ended by the time the call
// returns. A thread of Go's pool would still be alive.
func TestPamNativeFreshThread(t *testing.T) {
	const synchronize = 0x00100000
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	caller := pamTestThreadID()

	for i := 0; i < 3; i++ {
		var first, last, thread uintptr
		if err := (windowsPamDesktopOps{}).RunOnFreshThread(func() {
			first = pamTestThreadID()
			thread, _, _ = procPamTestOpenThread.Call(synchronize, 0, first)
			runtime.Gosched()
			time.Sleep(20 * time.Millisecond)
			last = pamTestThreadID()
		}); err != nil {
			t.Fatal(err)
		}
		if first == 0 || first == caller || first != last {
			t.Fatalf("thread at start %d, at end %d, caller %d; want one thread that is not the caller's", first, last, caller)
		}
		if thread == 0 {
			t.Fatal("OpenThread failed")
		}
		if ret, _, _ := procPamWaitForSingleObject.Call(thread, 0); uint32(ret) != 0 {
			t.Errorf("thread %d is still alive after the call (wait = %d)", first, uint32(ret))
		}
		procPamCloseHandle.Call(thread)
	}

	defer func() {
		if r := recover(); r != "boom" {
			t.Fatalf("recovered %v, want the panic of fn on the caller", r)
		}
	}()
	_ = (windowsPamDesktopOps{}).RunOnFreshThread(func() { panic("boom") })
	t.Fatal("the panic of fn was lost")
}

// The reported fault: a thread that owns a window cannot change its desktop
// (ERROR_BUSY), a fresh one can. The handle left behind by a thread that
// ended on the other desktop can be closed once RunOnFreshThread returns.
func TestPamNativeFreshThreadCanChangeDesktop(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ops := windowsPamDesktopOps{}

	name := pamUTF16("BreezePamTestDesktop")
	desk, _, callErr := procPamTestCreateDesktopW.Call(uintptr(unsafe.Pointer(&name[0])), 0, 0, 0, pamDesktopGenericAll, 0)
	if desk == 0 {
		t.Fatal(pamWin32Error("CreateDesktopW", callErr))
	}

	class := pamUTF16("STATIC")
	hwnd, _, callErr := procPamCreateWindowExW.Call(0, uintptr(unsafe.Pointer(&class[0])), 0, pamWSPopup, 0, 0, 10, 10, 0, 0, 0, 0)
	if hwnd == 0 {
		t.Fatal(pamWin32Error("CreateWindowExW", callErr))
	}
	defer procPamDestroyWindow.Call(hwnd)
	if err := ops.SetThreadDesktop(desk); !errors.Is(err, syscall.Errno(170)) {
		t.Errorf("SetThreadDesktop on a thread with a window: err = %v, want ERROR_BUSY (170)", err)
	}

	var setErr error
	if err := ops.RunOnFreshThread(func() { setErr = ops.SetThreadDesktop(desk) }); err != nil {
		t.Fatal(err)
	}
	if setErr != nil {
		t.Errorf("SetThreadDesktop on a fresh thread: %v", setErr)
	}
	// The handle must be gone afterwards: closed here, or (as Wine does, error
	// 6) already closed with the thread that was on it. ERROR_BUSY would mean
	// that the thread was still there.
	if err := ops.CloseDesktop(desk); err != nil && !errors.Is(err, syscall.Errno(6)) {
		t.Errorf("close after the thread ended: %v", err)
	}
}

// A dialog whose message loop is ended from outside is an error, takes its
// window down and leaves no WM_QUIT for the MessageBox fallback; one that is
// answered returns the answer.
func TestPamNativeDialogLoopEnds(t *testing.T) {
	content := pamDialogContentFromRequest(ipc.PamRequestDialog{ExePath: `C:\app.exe`, TimeoutSeconds: 30})
	run := func(presented func()) (res ipc.PamDialogResult, err error, quitLeft bool) {
		if threadErr := (windowsPamDesktopOps{}).RunOnFreshThread(func() {
			res, err = showPamDialogWindowContent(context.Background(), content, "", presented)
			quitLeft = pamTestQuitQueued()
		}); threadErr != nil {
			t.Fatal(threadErr)
		}
		return res, err, quitLeft
	}
	find := func() uintptr {
		class := pamUTF16(pamWndClassName)
		hwnd, _, _ := procFindWindowExW.Call(0, 0, uintptr(unsafe.Pointer(&class[0])), 0)
		return hwnd
	}

	res, err, quitLeft := run(func() { procPamPostQuitMessage.Call(0) })
	if !errors.Is(err, errPamDialogQuitUndecided) || res != (ipc.PamDialogResult{}) {
		t.Errorf("early WM_QUIT: result = %+v, err = %v; want a zero result and %v", res, err, errPamDialogQuitUndecided)
	}
	if quitLeft {
		t.Error("early WM_QUIT: destroying the abandoned window queued another WM_QUIT")
	}
	if hwnd := find(); hwnd != 0 {
		t.Errorf("early WM_QUIT: window %#x is still open", hwnd)
	}

	for _, tc := range []struct {
		name   string
		button uintptr
		want   ipc.PamDialogResult
	}{
		{"approve", pamIDApprove, ipc.PamDialogResult{Approved: true}},
		{"deny", pamIDDeny, ipc.PamDialogResult{DismissedByUser: true}},
	} {
		res, err, _ := run(func() {
			if hwnd := find(); hwnd == 0 {
				t.Errorf("%s: dialog window not found", tc.name)
				procPamPostQuitMessage.Call(0)
			} else {
				procPamPostMessageW.Call(hwnd, pamWMCommand, tc.button, 0)
			}
		})
		if err != nil || res != tc.want {
			t.Errorf("%s: result = %+v, err = %v; want %+v", tc.name, res, err, tc.want)
		}
	}
}
