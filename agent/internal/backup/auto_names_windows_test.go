package backup

import "testing"

// The real Windows path functions, for the names every other platform
// can only imitate.
func TestAutoNameWindowsMembership(t *testing.T) {
	for _, tc := range []struct {
		root, key string
		member    bool
	}{
		{`C:`, `C:\Data\f`, true},
		{`c:`, `C:\Data\f`, true},
		{`C:`, `C:Data\f`, true},
		{`C:.`, `C:\Data\f`, true},
		{`C:\`, `C:\Data\f`, true},
		{`\\?\C:`, `\\?\C:\Data\f`, true},
		{`\\?\c:`, `\\?\C:\Data\f`, true},
		{`C:`, `D:\Data\f`, false},
		{`C:foo`, `C:\foo\f`, false},
		{`C:\Data`, `C:\Database\f`, false},
	} {
		c := &seedCheckpoint{roots: []string{tc.root}, changedRoots: true}
		c.names = (&BackupManager{config: BackupConfig{Paths: c.roots}}).selectionNames(t.Context())
		if got := !c.excluded(c.names.liveKey(tc.key), ""); got != tc.member {
			t.Errorf("%s in %s: %t, want %t", tc.key, tc.root, got, tc.member)
		}
	}
}
