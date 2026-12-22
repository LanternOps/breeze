package backup

import (
	"testing"
	"time"
)

// Windows has no unix.Lutimes.
func backdateVerifyLink(*testing.T, string, time.Time) {}
