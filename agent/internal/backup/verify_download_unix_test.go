//go:build !windows

package backup

import (
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func backdateVerifyLink(t *testing.T, path string, old time.Time) {
	t.Helper()
	tv := unix.NsecToTimeval(old.UnixNano())
	if err := unix.Lutimes(path, []unix.Timeval{tv, tv}); err != nil {
		t.Fatal(err)
	}
}
