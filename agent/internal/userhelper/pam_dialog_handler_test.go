package userhelper

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #3177: handlePamDialog enforces the same SYSTEM-helper-with-pam-scope
// invariant as its pam_dismiss_consent and pam_close_dialog siblings, instead
// of relying only on the broker's sender-side gate.
func TestHandlePamDialogRejectsUnauthorizedHelpers(t *testing.T) {
	for _, tc := range []struct {
		name   string
		role   ipc.HelperRole
		scopes []string
	}{
		{"user helper", ipc.HelperRoleUser, []string{ipc.ScopePam}},
		{"system helper without pam scope", ipc.HelperRoleSystem, []string{"desktop"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var shown atomic.Int32
			swapShowPamDialog(t, func(context.Context, ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
				shown.Add(1)
				return ipc.PamDialogResult{Approved: true}, nil
			})
			client, peer := newPamDismissPipe(t, tc.role, tc.scopes...)

			startPamDialog(t, client, "req-unauth")
			env := recvByID(t, peer, 1)["req-unauth"]

			if env == nil || env.Type != ipc.TypePamDialogResult || env.Error == "" {
				t.Fatalf("response = %+v, want a pam_dialog_result error", env)
			}
			if !strings.Contains(env.Error, "requires SYSTEM helper with pam scope") {
				t.Fatalf("error = %q, want the SYSTEM-helper requirement", env.Error)
			}
			if got := shown.Load(); got != 0 {
				t.Fatalf("dialog shown %d times, want 0", got)
			}
		})
	}
}

// #3177: a dialog that could not be put on the input desktop is a failure the
// agent sees (an error response, so it records a dialog error rather than a
// user decision or a timeout), not a silent render somewhere else.
func TestHandlePamDialogReportsShowFailureAsError(t *testing.T) {
	attachErr := errors.New(`attach dialog thread to input desktop "Winlogon": SetThreadDesktop: The requested resource is in use. (Win32 error 170)`)
	swapShowPamDialog(t, func(context.Context, ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
		return ipc.PamDialogResult{}, attachErr
	})
	client, peer := newPamDismissPipe(t, ipc.HelperRoleSystem, ipc.ScopePam)

	startPamDialog(t, client, "req-fail")
	env := recvByID(t, peer, 1)["req-fail"]

	if env == nil || env.Type != ipc.TypePamDialogResult {
		t.Fatalf("response = %+v, want a pam_dialog_result", env)
	}
	if !strings.Contains(env.Error, "Win32 error 170") || !strings.Contains(env.Error, "Winlogon") {
		t.Fatalf("error = %q, want the attach failure with its Win32 error", env.Error)
	}
	if len(env.Payload) != 0 && string(env.Payload) != "null" {
		var res ipc.PamDialogResult
		if err := json.Unmarshal(env.Payload, &res); err == nil && res.Approved {
			t.Fatalf("failed dialog reported approved: %+v", res)
		}
	}
	if client.pamDialogs.lookup("req-fail") != nil {
		t.Fatal("failed dialog left registered")
	}
}

// A panic while showing must still answer the agent, so it does not wait out
// its round-trip timeout.
func TestHandlePamDialogReportsPanicAsError(t *testing.T) {
	swapShowPamDialog(t, func(context.Context, ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
		panic("boom")
	})
	client, peer := newPamDismissPipe(t, ipc.HelperRoleSystem, ipc.ScopePam)

	startPamDialog(t, client, "req-panic")
	env := recvByID(t, peer, 1)["req-panic"]

	if env == nil || env.Type != ipc.TypePamDialogResult || env.Error == "" {
		t.Fatalf("response = %+v, want a pam_dialog_result error", env)
	}
	if client.pamDialogs.lookup("req-panic") != nil {
		t.Fatal("panicked dialog left registered")
	}
}
