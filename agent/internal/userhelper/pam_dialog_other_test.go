//go:build !windows

package userhelper

import (
	"context"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// Nothing is shown off Windows, so nobody can have dismissed it.
func TestShowPamDialogOffWindowsIsAnError(t *testing.T) {
	if res, err := showPamDialog(context.Background(), ipc.PamRequestDialog{}); err == nil || res != (ipc.PamDialogResult{}) {
		t.Fatalf("result = %+v, err = %v; want a zero result and an error", res, err)
	}
}
