//go:build !windows

package bitlockerwmi

import (
	"context"
	"errors"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

var errWindowsOnly = errors.New("BitLocker is Windows-only")

type otherVolume struct{}

func newVolume() restartsuspend.Volume { return otherVolume{} }

func (otherVolume) Status(context.Context) (restartsuspend.Status, error) {
	return restartsuspend.Status{Installed: false}, nil
}

func (otherVolume) Suspend(context.Context, int) error { return errWindowsOnly }

func (otherVolume) Resume(context.Context) error { return errWindowsOnly }
