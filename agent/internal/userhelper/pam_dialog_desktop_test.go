package userhelper

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #3177: the attach, show and restore steps run on a freshly created OS thread
// (one that has never owned windows or hooks, so SetThreadDesktop cannot fail
// with ERROR_BUSY because of it), and an attach failure is returned to the
// caller instead of the dialog being drawn on the helper's own desktop.
func TestRunOnInputDesktop(t *testing.T) {
	errDesktop := errors.New("desktop operation failed")
	errThread := errors.New("CreateThread failed")
	tests := []struct {
		name      string
		configure func(*fakePamDesktopOps)
		wantCalls []string
		wantShown bool
		wantErr   error
		wantInErr string
	}{
		{
			name:      "fresh thread creation failure shows nothing",
			configure: func(ops *fakePamDesktopOps) { ops.threadErr = errThread },
			wantCalls: []string{"thread"},
			wantErr:   errThread,
		},
		{
			name:      "current desktop lookup failure shows nothing",
			configure: func(ops *fakePamDesktopOps) { ops.currentErr = errDesktop },
			wantCalls: []string{"thread", "current", "exit"},
			wantErr:   errDesktop,
		},
		{
			name:      "input desktop open failure shows nothing",
			configure: func(ops *fakePamDesktopOps) { ops.openErr = errDesktop },
			wantCalls: []string{"thread", "current", "open", "exit"},
			wantErr:   errDesktop,
		},
		{
			name:      "input desktop name failure closes handle and shows nothing",
			configure: func(ops *fakePamDesktopOps) { ops.nameErr = errDesktop },
			wantCalls: []string{"thread", "current", "open", "name:2", "close:2", "exit"},
			wantErr:   errDesktop,
		},
		{
			name: "attach failure closes handle, shows nothing and names the desktop",
			configure: func(ops *fakePamDesktopOps) {
				ops.setErrors[2] = errDesktop
			},
			wantCalls: []string{"thread", "current", "open", "name:2", "set:2", "close:2", "exit"},
			wantErr:   errDesktop,
			wantInErr: `"Winlogon"`,
		},
		{
			name:      "success restores original before closing, all on the fresh thread",
			configure: func(*fakePamDesktopOps) {},
			wantCalls: []string{"thread", "current", "open", "name:2", "set:2", "show", "set:1", "close:2", "exit"},
			wantShown: true,
		},
		{
			name: "restore failure leaves the handle open and the thread exits",
			configure: func(ops *fakePamDesktopOps) {
				ops.setErrors[1] = errDesktop
			},
			wantCalls: []string{"thread", "current", "open", "name:2", "set:2", "show", "set:1", "exit"},
			wantShown: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ops := newFakePamDesktopOps()
			tc.configure(ops)

			shown := false
			err := runOnInputDesktop(ops, func(inputDesktopName string) {
				ops.record("show")
				shown = true
				if inputDesktopName != "Winlogon" {
					t.Errorf("input desktop name = %q, want %q", inputDesktopName, "Winlogon")
				}
			})

			if shown != tc.wantShown {
				t.Fatalf("shown = %v, want %v", shown, tc.wantShown)
			}
			if tc.wantErr == nil && err != nil {
				t.Fatalf("err = %v, want nil", err)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want it to wrap %v", err, tc.wantErr)
			}
			if tc.wantInErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantInErr)) {
				t.Fatalf("err = %v, want it to contain %s", err, tc.wantInErr)
			}
			if got := ops.snapshot(); !reflect.DeepEqual(got, tc.wantCalls) {
				t.Fatalf("calls = %v, want %v", got, tc.wantCalls)
			}
			if off := ops.offThreadCalls(); len(off) != 0 {
				t.Fatalf("desktop calls made off the fresh thread: %v", off)
			}
		})
	}
}

func TestRunOnInputDesktopRestoresAfterDialogPanicAndRepanicsOnCaller(t *testing.T) {
	ops := newFakePamDesktopOps()
	const panicValue = "dialog panic"

	var recovered any
	func() {
		defer func() { recovered = recover() }()
		_ = runOnInputDesktop(ops, func(string) {
			ops.record("show")
			panic(panicValue)
		})
	}()

	if recovered != panicValue {
		t.Fatalf("recovered panic = %v, want %q", recovered, panicValue)
	}
	wantCalls := []string{"thread", "current", "open", "name:2", "set:2", "show", "set:1", "close:2", "exit"}
	if got := ops.snapshot(); !reflect.DeepEqual(got, wantCalls) {
		t.Fatalf("calls after panic = %v, want %v", got, wantCalls)
	}
}

func TestShowPamDialogOnInputDesktopPropagatesAttachFailure(t *testing.T) {
	ops := newFakePamDesktopOps()
	errBusy := errors.New("SetThreadDesktop: busy")
	ops.setErrors[2] = errBusy

	res, err := showPamDialogOnInputDesktop(ops, func(string) ipc.PamDialogResult {
		t.Fatal("dialog shown after a failed attach")
		return ipc.PamDialogResult{Approved: true}
	})

	if !errors.Is(err, errBusy) {
		t.Fatalf("err = %v, want it to wrap %v", err, errBusy)
	}
	if res.Approved {
		t.Fatalf("result = %+v, want not approved", res)
	}
}

func TestShowPamDialogOnInputDesktopReturnsDialogResult(t *testing.T) {
	ops := newFakePamDesktopOps()
	res, err := showPamDialogOnInputDesktop(ops, func(string) ipc.PamDialogResult {
		return ipc.PamDialogResult{Approved: true}
	})
	if err != nil || !res.Approved {
		t.Fatalf("result = %+v, err = %v; want approved, nil", res, err)
	}
}

func TestPamWin32ErrorCarriesTheErrno(t *testing.T) {
	const errorBusy = syscall.Errno(170)
	err := pamWin32Error("SetThreadDesktop", errorBusy)
	if !errors.Is(err, errorBusy) {
		t.Fatalf("err = %v, want it to wrap the errno", err)
	}
	if !strings.HasPrefix(err.Error(), "SetThreadDesktop: ") || !strings.Contains(err.Error(), "(Win32 error 170)") {
		t.Fatalf("err = %q, want the call name and the Win32 error number", err.Error())
	}

	// A zero errno (the call set no last error) names the call and says so,
	// instead of "The operation completed successfully."
	err = pamWin32Error("OpenInputDesktop", syscall.Errno(0))
	if err.Error() != "OpenInputDesktop: failed with no Win32 error recorded" {
		t.Fatalf("err = %q, want the call name and no-error-recorded text", err.Error())
	}
}

// fakePamDesktopOps records the desktop lifecycle. RunOnFreshThread runs fn on
// a new goroutine and records any desktop call made outside it, standing in
// for the native thread the Windows implementation creates.
type fakePamDesktopOps struct {
	mu          sync.Mutex
	calls       []string
	offThread   []string
	onThread    bool
	threadErr   error
	currentErr  error
	openErr     error
	nameErr     error
	setErrors   map[uintptr]error
	closeErrors map[uintptr]error
}

func newFakePamDesktopOps() *fakePamDesktopOps {
	return &fakePamDesktopOps{
		setErrors:   make(map[uintptr]error),
		closeErrors: make(map[uintptr]error),
	}
}

func (f *fakePamDesktopOps) record(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
	if !f.onThread {
		f.offThread = append(f.offThread, call)
	}
}

func (f *fakePamDesktopOps) snapshot() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func (f *fakePamDesktopOps) offThreadCalls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.offThread...)
}

func (f *fakePamDesktopOps) RunOnFreshThread(fn func()) error {
	f.mu.Lock()
	f.calls = append(f.calls, "thread")
	f.mu.Unlock()
	if f.threadErr != nil {
		return f.threadErr
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.mu.Lock()
		f.onThread = true
		f.mu.Unlock()
		defer func() {
			f.mu.Lock()
			f.onThread = false
			f.calls = append(f.calls, "exit")
			f.mu.Unlock()
		}()
		fn()
	}()
	<-done
	return nil
}

func (f *fakePamDesktopOps) CurrentThreadDesktop() (uintptr, error) {
	f.record("current")
	return 1, f.currentErr
}

func (f *fakePamDesktopOps) OpenInputDesktop() (uintptr, error) {
	f.record("open")
	return 2, f.openErr
}

func (f *fakePamDesktopOps) DesktopName(handle uintptr) (string, error) {
	f.record(fmt.Sprintf("name:%d", handle))
	return "Winlogon", f.nameErr
}

func (f *fakePamDesktopOps) SetThreadDesktop(handle uintptr) error {
	f.record(fmt.Sprintf("set:%d", handle))
	return f.setErrors[handle]
}

func (f *fakePamDesktopOps) CloseDesktop(handle uintptr) error {
	f.record(fmt.Sprintf("close:%d", handle))
	return f.closeErrors[handle]
}
