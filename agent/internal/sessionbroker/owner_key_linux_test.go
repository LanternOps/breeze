package sessionbroker

import (
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestOwnerKeyLinuxHomeFactsFromFilesystem(t *testing.T) {
	dir := t.TempDir()
	var st unix.Statx_t
	if err := unix.Statx(unix.AT_FDCWD, dir, 0, unix.STATX_INO|unix.STATX_BTIME, &st); err != nil {
		t.Skipf("statx unavailable on test filesystem: %v", err)
	}
	facts, err := linuxHomeFacts("alice", dir)
	if err != nil || facts.HomeInode != st.Ino {
		t.Fatalf("home inode = %d, want %d, err=%v", facts.HomeInode, st.Ino, err)
	}
	if st.Mask&unix.STATX_BTIME == 0 {
		if facts.HomeBirthTime != nil {
			t.Fatal("filesystem supplied no birth time")
		}
		return
	}
	want := time.Unix(st.Btime.Sec, int64(st.Btime.Nsec))
	if facts.HomeBirthTime == nil || !facts.HomeBirthTime.Equal(want) {
		t.Fatal("home birth time differs from statx")
	}
}
