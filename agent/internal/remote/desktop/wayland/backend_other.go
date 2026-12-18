//go:build !linux

package wayland

import (
	"context"
	"errors"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

func newBackend() desktop.SessionBackend { return unsupportedBackend{} }

type unsupportedBackend struct{}

func (unsupportedBackend) Open(context.Context, desktop.CaptureConfig) (desktop.BackendSession, error) {
	return nil, errors.New("wayland capture is only available on linux")
}

func (unsupportedBackend) Probe(context.Context) error {
	return errors.New("wayland capture is only available on linux")
}
