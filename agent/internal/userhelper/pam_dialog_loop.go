package userhelper

import (
	"context"
	"errors"
	"fmt"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// What counts as the user's answer to the elevation dialog. No build tag: the
// callers are Windows-only, so the rules are written over plain values and
// tested on every platform. Anything that is not an answer is an error, which
// the agent treats as a deny and records as a dialog failure (#3177).

var (
	// errPamWindowNotCreated: the custom window never got on screen, so the
	// MessageBox may stand in for it.
	errPamWindowNotCreated = errors.New("the elevation window could not be created")
	// errPamDialogQuitUndecided: the message loop got WM_QUIT although no
	// button, close or countdown had decided the dialog.
	errPamDialogQuitUndecided = errors.New("the elevation dialog ended without a decision (WM_QUIT)")
)

// pamMessageLoopEnd classifies a GetMessageW return value. done ends the
// loop; a non-nil err means the dialog broke and its result must not be used.
// decided says whether the dialog had been decided by then.
//
// GetMessageW returns a 32-bit BOOL, so only the low half of the register
// counts: -1 can arrive as 0xFFFFFFFF.
func pamMessageLoopEnd(ret uintptr, callErr error, decided bool) (done bool, err error) {
	switch int32(uint32(ret)) {
	case -1:
		return true, pamWin32Error("GetMessageW", callErr)
	case 0:
		if !decided {
			return true, errPamDialogQuitUndecided
		}
		return true, nil
	}
	return false, nil
}

const (
	pamMessageBoxYes = 6 // IDYES
	pamMessageBoxNo  = 7 // IDNO
)

// pamMessageBoxResult maps the return value of the Yes/No MessageBox. Only
// its two buttons are answers: 0 means the call failed, and any other value
// means something else ended the box.
func pamMessageBoxResult(ret uintptr, callErr error) (ipc.PamDialogResult, error) {
	switch int32(uint32(ret)) {
	case pamMessageBoxYes:
		return ipc.PamDialogResult{Approved: true}, nil
	case pamMessageBoxNo:
		return ipc.PamDialogResult{Approved: false, DismissedByUser: true}, nil
	case 0:
		return ipc.PamDialogResult{}, pamWin32Error("MessageBoxW", callErr)
	}
	return ipc.PamDialogResult{}, fmt.Errorf("MessageBoxW ended without an answer (returned %d)", int32(uint32(ret)))
}

// renderPamDialog shows the custom window, or the MessageBox when the window
// could not be created. A window that was on screen and then broke is not
// replaced by a second dialog: its error goes to the agent. The MessageBox
// cannot be closed from outside, so it is skipped once ctx has ended.
func renderPamDialog(ctx context.Context, window, messageBox func() (ipc.PamDialogResult, error)) (ipc.PamDialogResult, error) {
	result, err := window()
	if err == nil {
		return result, nil
	}
	if !errors.Is(err, errPamWindowNotCreated) {
		return ipc.PamDialogResult{}, err
	}
	if ctx.Err() != nil {
		return ipc.PamDialogResult{}, fmt.Errorf("the agent closed the elevation dialog before it was shown: %w", ctx.Err())
	}
	log.Warn("pam: custom elevation dialog unavailable; falling back to MessageBox", "error", err.Error())
	result, err = messageBox()
	if err != nil {
		return ipc.PamDialogResult{}, err
	}
	return result, nil
}
