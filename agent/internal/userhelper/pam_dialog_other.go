//go:build !windows

package userhelper

import (
	"context"
	"errors"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func showPamDialog(context.Context, ipc.PamRequestDialog) (ipc.PamDialogResult, error) {
	return ipc.PamDialogResult{}, errors.New("the elevation dialog is shown only on Windows")
}

// showSystemPromptOS: the SYSTEM helper renders prompts only on Windows (it
// advertises nothing elsewhere).
func showSystemPromptOS(context.Context, nativePromptModel, func()) nativeOutcome {
	return nativeOutcome{Err: errors.New("the SYSTEM helper renders prompts only on Windows")}
}
