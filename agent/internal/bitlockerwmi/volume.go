package bitlockerwmi

import "github.com/breeze-rmm/agent/internal/restartsuspend"

// New returns BitLocker on the system volume. On a platform without BitLocker
// it reports "not installed", so restarts there are never suspended or held.
func New() restartsuspend.Volume { return newVolume() }
