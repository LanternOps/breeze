//go:build windows

package userhelper

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/breeze-rmm/agent/internal/ipc"
)

var (
	pamDialogUser32   = syscall.NewLazyDLL("user32.dll")
	pamDialogKernel32 = syscall.NewLazyDLL("kernel32.dll")

	procMessageBoxW                  = pamDialogUser32.NewProc("MessageBoxW")
	procPamOpenInputDesktop          = pamDialogUser32.NewProc("OpenInputDesktop")
	procPamGetThreadDesktop          = pamDialogUser32.NewProc("GetThreadDesktop")
	procPamSetThreadDesktop          = pamDialogUser32.NewProc("SetThreadDesktop")
	procPamCloseDesktop              = pamDialogUser32.NewProc("CloseDesktop")
	procPamGetUserObjectInformationW = pamDialogUser32.NewProc("GetUserObjectInformationW")
	procPamGetCurrentThreadID        = pamDialogKernel32.NewProc("GetCurrentThreadId")
	procPamCreateThread              = pamDialogKernel32.NewProc("CreateThread")
	procPamCloseHandle               = pamDialogKernel32.NewProc("CloseHandle")
	procPamWaitForSingleObject       = pamDialogKernel32.NewProc("WaitForSingleObject")
)

const (
	mbYesNo         = 0x00000004
	mbDefButton2    = 0x00000100 // No is the default, so Enter denies
	mbIconWarning   = 0x00000030
	mbSystemModal   = 0x00001000
	mbSetForeground = 0x00010000
	mbTopMost       = 0x00040000

	pamDesktopGenericAll = 0x10000000
	pamUOIName           = 2

	// pamThreadExitWaitMs bounds the wait for the dialog thread to end after
	// its Go code has returned. It normally ends at once; the bound keeps a
	// thread stuck in its exit from holding back the user's answer.
	pamThreadExitWaitMs = 2000

	// pamDialogTitle is the window/dialog caption for the elevation prompt.
	// Defined here (windows-only) because only the Win32 dialog and MessageBox
	// renderings use it; the cross-platform content helpers do not.
	pamDialogTitle = "Breeze — Elevation Request"
)

// showPamDialog shows the elevation dialog on the desktop that has input now.
// Ending ctx (pam_close_dialog, #10370) closes the custom window; the
// MessageBox fallback cannot be closed from outside, so it is skipped once ctx
// has ended. An error means the user did not answer: the dialog was not shown,
// or it broke while it was open (#3177).
func showPamDialog(ctx context.Context, req ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
	return showPamDialogOnInputDesktop(windowsPamDesktopOps{}, func(string) (ipc.PamDialogResult, error) {
		// The custom window is the primary rendering; the plain MessageBox
		// stays as a fallback so a class-registration or window-creation
		// failure can never swallow an elevation prompt.
		return renderPamDialog(ctx,
			func() (ipc.PamDialogResult, error) { return showPamDialogWindow(ctx, req) },
			func() (ipc.PamDialogResult, error) { return showPamMessageBox(req) })
	})
}

// showSystemPromptOS draws elevation.request's first question for the
// SYSTEM helper's prompt renderer (#10190 W07, P14): the PAM window with the
// agent's catalog copy, on the desktop that has input now and nowhere else.
// There is no MessageBox fallback: a prompt that cannot be drawn answers
// render_failed and the agent ends the question (it is never re-asked).
func showSystemPromptOS(ctx context.Context, m nativePromptModel, presented func()) nativeOutcome {
	c, err := pamDialogContentFromModel(m)
	if err != nil {
		return nativeOutcome{Err: err}
	}
	var out nativeOutcome
	err = runOnInputDesktop(windowsPamDesktopOps{}, func(string) {
		res, err := showPamDialogWindowContent(ctx, c, "", presented)
		if err != nil {
			out = nativeOutcome{Err: err}
			return
		}
		out = systemPromptOutcome(c, res)
	})
	if err != nil {
		return nativeOutcome{Err: fmt.Errorf("the input desktop is not available: %w", err)}
	}
	return out
}

// showPamMessageBox is the plain fallback rendering.
func showPamMessageBox(req ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
	title := syscall.StringToUTF16Ptr(pamDialogTitle)
	body := syscall.StringToUTF16Ptr(buildPamDialogBody(req))
	flags := uintptr(mbYesNo | mbDefButton2 | mbIconWarning | mbTopMost | mbSystemModal | mbSetForeground)

	ret, _, callErr := procMessageBoxW.Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), flags)
	return pamMessageBoxResult(ret, callErr)
}

// windowsPamDesktopOps is the real pamDesktopOps. Win32 BOOL results are 32
// bits wide, so only the low half of the returned register is compared.
type windowsPamDesktopOps struct{}

// pamFreshThreadJob is one RunOnFreshThread call. The native thread gets it
// by id: a Go pointer must not travel through CreateThread's parameter.
type pamFreshThreadJob struct {
	fn       func()
	done     chan struct{}
	panicked bool
	panicVal any
}

var (
	pamFreshThreadJobs   sync.Map // uintptr id -> *pamFreshThreadJob
	pamFreshThreadNextID atomic.Uintptr
	pamFreshThreadOnce   sync.Once
	pamFreshThreadProc   uintptr
)

// pamFreshThreadStart is the native thread's start routine. The Go runtime
// runs a syscall.NewCallback callback that arrives on a thread it did not
// create on that same thread, with the goroutine locked to it for the whole
// call (Go issue #6751), so all of job.fn runs on the new thread. Returning
// ends the thread; it is never reused. A panic must not unwind into the
// native frame, so it is caught here and re-raised on the waiting caller.
func pamFreshThreadStart(id uintptr) uintptr {
	v, ok := pamFreshThreadJobs.LoadAndDelete(id)
	if !ok {
		return 1
	}
	job := v.(*pamFreshThreadJob)
	defer close(job.done)
	defer func() {
		if r := recover(); r != nil {
			job.panicked, job.panicVal = true, r
		}
	}()
	job.fn()
	return 0
}

// RunOnFreshThread runs fn on a thread created here with CreateThread, not on
// one from Go's pool. A pooled thread may have hosted a window, MessageBox or
// hook before (the banner, consent and notify prompts and earlier PAM dialogs
// all run on pooled threads), and SetThreadDesktop then fails with
// ERROR_BUSY (#3177). A thread that has run nothing else owns neither.
func (windowsPamDesktopOps) RunOnFreshThread(fn func()) error {
	pamFreshThreadOnce.Do(func() { pamFreshThreadProc = syscall.NewCallback(pamFreshThreadStart) })

	job := &pamFreshThreadJob{fn: fn, done: make(chan struct{})}
	id := pamFreshThreadNextID.Add(1)
	pamFreshThreadJobs.Store(id, job)
	handle, _, callErr := procPamCreateThread.Call(0, 0, pamFreshThreadProc, id, 0, 0)
	if handle == 0 {
		pamFreshThreadJobs.Delete(id)
		return pamWin32Error("CreateThread", callErr)
	}
	<-job.done
	// done is closed by Go code still running on the thread. Wait for the
	// thread itself: only then is it off its desktop.
	if ret, _, waitErr := procPamWaitForSingleObject.Call(handle, pamThreadExitWaitMs); uint32(ret) != 0 {
		log.Warn("pam: dialog thread has not ended", "wait", uint32(ret), "error", pamWin32Error("WaitForSingleObject", waitErr).Error())
	}
	if ret, _, closeErr := procPamCloseHandle.Call(handle); uint32(ret) == 0 {
		log.Warn("pam: failed to close dialog thread handle", "error", pamWin32Error("CloseHandle", closeErr).Error())
	}
	if job.panicked {
		panic(job.panicVal)
	}
	return nil
}

func (windowsPamDesktopOps) CurrentThreadDesktop() (uintptr, error) {
	threadID, _, _ := procPamGetCurrentThreadID.Call()
	handle, _, callErr := procPamGetThreadDesktop.Call(threadID)
	if handle == 0 {
		return 0, pamWin32Error("GetThreadDesktop", callErr)
	}
	return handle, nil
}

func (windowsPamDesktopOps) OpenInputDesktop() (uintptr, error) {
	handle, _, callErr := procPamOpenInputDesktop.Call(0, 0, uintptr(pamDesktopGenericAll))
	if handle == 0 {
		return 0, pamWin32Error("OpenInputDesktop", callErr)
	}
	return handle, nil
}

func (windowsPamDesktopOps) DesktopName(handle uintptr) (string, error) {
	var buffer [128]uint16
	var needed uint32
	ret, _, callErr := procPamGetUserObjectInformationW.Call(
		handle,
		pamUOIName,
		uintptr(unsafe.Pointer(&buffer[0])),
		uintptr(len(buffer)*2),
		uintptr(unsafe.Pointer(&needed)),
	)
	if uint32(ret) == 0 {
		return "", pamWin32Error("GetUserObjectInformationW(UOI_NAME)", callErr)
	}

	length := int(needed / 2)
	if length > len(buffer) {
		length = len(buffer)
	}
	for i := 0; i < length; i++ {
		if buffer[i] == 0 {
			length = i
			break
		}
	}
	name := syscall.UTF16ToString(buffer[:length])
	if name == "" {
		return "", fmt.Errorf("GetUserObjectInformationW(UOI_NAME) returned an empty name")
	}
	return name, nil
}

func (windowsPamDesktopOps) SetThreadDesktop(handle uintptr) error {
	ret, _, callErr := procPamSetThreadDesktop.Call(handle)
	if uint32(ret) == 0 {
		return pamWin32Error("SetThreadDesktop", callErr)
	}
	return nil
}

func (windowsPamDesktopOps) CloseDesktop(handle uintptr) error {
	ret, _, callErr := procPamCloseDesktop.Call(handle)
	if uint32(ret) == 0 {
		return pamWin32Error("CloseDesktop", callErr)
	}
	return nil
}
