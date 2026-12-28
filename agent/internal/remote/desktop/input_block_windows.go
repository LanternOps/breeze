//go:build windows

package desktop

import (
	"strings"
	"time"
)

var procBlockInput = user32.NewProc("BlockInput")

// mainThreadID is the process's main thread: Go runs init functions on it.
var mainThreadID = inputThreadID()

func inputThreadID() uint32 {
	id, _, _ := procGetCurrentThreadId.Call()
	return uint32(id)
}

// windowsInputThread injects the input of every session of this process and
// holds the local-input block (see input_thread_block.go).
//
// BlockInput needs the same or a higher integrity level than the foreground
// thread; the agent and its helper run as LocalSystem.
var windowsInputThread = newInputThread(func() inputThreadOS { return &windowsInputThreadOS{} })

func newInputBlockBackend() inputBlockBackend {
	return inputThreadBlockBackend{windowsInputThread}
}

// windowsInputThreadOS is the state and the system calls of one input thread.
type windowsInputThreadOS struct {
	lastDesktopSync time.Time
	currentDesktop  uintptr // opened by SyncDesktop, 0 until the first switch
	firstDesktop    uintptr // the thread's desktop before that; not ours to close
}

func (o *windowsInputThreadOS) OnMainThread() bool { return inputThreadID() == mainThreadID }

func (o *windowsInputThreadOS) NormalDesktop() (normal, known bool) {
	name := getCurrentInputDesktopName()
	return strings.EqualFold(name, "Default"), name != ""
}

func (o *windowsInputThreadOS) BlockInput(on bool) bool {
	var arg uintptr
	if on {
		arg = 1
	}
	ret, _, _ := procBlockInput.Call(arg)
	return ret != 0
}

// SyncDesktop switches the thread to the active input desktop so that
// SendInput works on the Winlogon/UAC secure desktop. Without force it
// re-checks only every 500ms, to avoid overhead on every input event.
func (o *windowsInputThreadOS) SyncDesktop(force bool) {
	now := time.Now()
	if !force && now.Sub(o.lastDesktopSync) < 500*time.Millisecond {
		return
	}
	o.lastDesktopSync = now

	hDesk, _, _ := procOpenInputDesktop.Call(0, 0, uintptr(desktopGenericAll))
	if hDesk == 0 {
		return
	}
	before, _, _ := procGetThreadDesktop.Call(uintptr(inputThreadID()))
	ret, _, _ := procSetThreadDesktop.Call(hDesk)
	if ret == 0 {
		// Already on this desktop, or can't switch: close the handle.
		procCloseDesktop.Call(hDesk)
		return
	}
	old := o.currentDesktop
	o.currentDesktop = hDesk
	if old != 0 {
		procCloseDesktop.Call(old)
	} else {
		o.firstDesktop = before
	}
}

// Close puts the thread back on its first desktop and closes the handle of the
// current one. When the thread cannot go back, the handle is in use and stays.
func (o *windowsInputThreadOS) Close() {
	if o.currentDesktop == 0 || o.firstDesktop == 0 {
		return
	}
	if ret, _, _ := procSetThreadDesktop.Call(o.firstDesktop); ret == 0 {
		return
	}
	procCloseDesktop.Call(o.currentDesktop)
	o.currentDesktop = 0
}
