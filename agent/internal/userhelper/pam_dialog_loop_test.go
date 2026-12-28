package userhelper

import (
	"context"
	"errors"
	"strings"
	"syscall"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// GetMessageW returns a 32-bit BOOL: only the low half of the raw register is
// defined, so -1 can arrive with or without the upper half set.
func TestPamMessageLoopEnd(t *testing.T) {
	const errInvalidWindow = syscall.Errno(1400)
	for _, tc := range []struct {
		name     string
		ret      uint64
		decided  bool
		wantDone bool
		wantErr  error
	}{
		{"a message keeps the loop running", 1, false, false, nil},
		{"WM_QUIT after a decision ends normally", 0, true, true, nil},
		{"WM_QUIT without a decision is an error", 0, false, true, errPamDialogQuitUndecided},
		{"-1 in the low 32 bits is an error", 0xFFFFFFFF, false, true, errInvalidWindow},
		{"-1 sign-extended is an error", 0xFFFFFFFFFFFFFFFF, false, true, errInvalidWindow},
		{"-1 is an error even after a decision", 0xFFFFFFFF, true, true, errInvalidWindow},
	} {
		t.Run(tc.name, func(t *testing.T) {
			done, err := pamMessageLoopEnd(uintptr(tc.ret), errInvalidWindow, tc.decided)
			if done != tc.wantDone {
				t.Fatalf("done = %v, want %v", done, tc.wantDone)
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want it to wrap %v", err, tc.wantErr)
			}
		})
	}

	_, err := pamMessageLoopEnd(uintptr(0xFFFFFFFF), errInvalidWindow, false)
	if err == nil || !strings.Contains(err.Error(), "GetMessageW") || !strings.Contains(err.Error(), "(Win32 error 1400)") {
		t.Fatalf("err = %v, want the call name and the Win32 error number", err)
	}
}

// Only the two buttons of a Yes/No box are answers of the user.
func TestPamMessageBoxResult(t *testing.T) {
	for _, tc := range []struct {
		name    string
		ret     uintptr
		want    ipc.PamDialogResult
		wantErr bool
	}{
		{"Yes approves", 6, ipc.PamDialogResult{Approved: true}, false},
		{"No is the user's denial", 7, ipc.PamDialogResult{DismissedByUser: true}, false},
		{"zero is a failed call", 0, ipc.PamDialogResult{}, true},
		{"any other value is not an answer", 2, ipc.PamDialogResult{}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := pamMessageBoxResult(tc.ret, syscall.Errno(5))
			if got != tc.want || (err != nil) != tc.wantErr {
				t.Fatalf("result = %+v, err = %v; want %+v, error %v", got, err, tc.want, tc.wantErr)
			}
		})
	}
}

// The MessageBox stands in for a window that never appeared. A window that
// was on screen and broke is an error for the agent, not a second dialog.
func TestRenderPamDialog(t *testing.T) {
	approved := ipc.PamDialogResult{Approved: true}
	broken := errors.New("GetMessageW failed")
	boxErr := errors.New("MessageBoxW failed")
	canceled, cancel := context.WithCancel(context.Background())
	cancel()

	for _, tc := range []struct {
		name      string
		ctx       context.Context
		windowErr error
		boxErr    error
		want      ipc.PamDialogResult
		wantErr   error
		wantBox   bool
	}{
		{name: "window result is returned", want: approved},
		{name: "window that broke is an error without a second dialog", windowErr: broken, wantErr: broken},
		{name: "window never created falls back", windowErr: errPamWindowNotCreated, want: ipc.PamDialogResult{DismissedByUser: true}, wantBox: true},
		{name: "fallback failure is an error", windowErr: errPamWindowNotCreated, boxErr: boxErr, wantErr: boxErr, wantBox: true},
		{name: "no fallback once the agent closed the dialog", ctx: canceled, windowErr: errPamWindowNotCreated, wantErr: context.Canceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := tc.ctx
			if ctx == nil {
				ctx = context.Background()
			}
			box := false
			got, err := renderPamDialog(ctx,
				func() (ipc.PamDialogResult, error) {
					// A failed window never carries its result out.
					return approved, tc.windowErr
				},
				func() (ipc.PamDialogResult, error) {
					box = true
					return ipc.PamDialogResult{DismissedByUser: true}, tc.boxErr
				})
			if box != tc.wantBox {
				t.Fatalf("MessageBox shown = %v, want %v", box, tc.wantBox)
			}
			if !errors.Is(err, tc.wantErr) || (tc.wantErr == nil && err != nil) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if got != tc.want {
				t.Fatalf("result = %+v, want %+v", got, tc.want)
			}
		})
	}
}
