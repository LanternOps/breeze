package backup

import "testing"

// One folding rule decides both "is this the same volume" when the volume list
// for the shadow copy is built and when a root is looked up in the session's
// shadow map (#13803). It folds ASCII letters only: drive letters are ASCII,
// and a rule that merged two volumes the lookup then told apart would leave
// the second one reading the live volume.
func TestFoldVolumeKey(t *testing.T) {
	tests := []struct {
		a, b string
		same bool
	}{
		{"C:", "c:", true},
		{"C:", "D:", false},
		{`\\SRV\Share`, `\\srv\share`, true},
		{`\\srv\share`, `\\srv\share2`, false},
		// Non-ASCII letters are never folded, so a pair the lookup would
		// not match is never merged either.
		{`\\srv\ıx`, `\\srv\IX`, false},
		{`\\srv\Äx`, `\\srv\äx`, false},
	}
	for _, tt := range tests {
		if got := foldVolumeKey(tt.a) == foldVolumeKey(tt.b); got != tt.same {
			t.Errorf("same volume %q / %q = %v, want %v", tt.a, tt.b, got, tt.same)
		}
	}
}
