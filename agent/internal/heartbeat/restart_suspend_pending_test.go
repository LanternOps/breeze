package heartbeat

import "testing"

// Review fix: PendingFileRenameOperations stays set for good on many PCs
// (antivirus, updaters), so it must not keep BitLocker suspended for the full
// 24 hours. Only Windows Update and component servicing count.
func TestRestartStillPendingIgnoresFileRenames(t *testing.T) {
	cases := []struct {
		reasons []string
		want    bool
	}{
		{nil, false},
		{[]string{"Pending file rename operations"}, false},
		{[]string{"Pending file rename operations", "Pending file rename operations (v2)"}, false},
		{[]string{"Windows Update requires reboot"}, true},
		{[]string{"Pending file rename operations", "Component servicing reboot pending"}, true},
	}
	for _, c := range cases {
		if got := restartStillPending(c.reasons); got != c.want {
			t.Errorf("restartStillPending(%v) = %v, want %v", c.reasons, got, c.want)
		}
	}
}
