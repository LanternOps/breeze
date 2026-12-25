//go:build windows

package hyperv

import "testing"

// The ESP's volume path comes from PowerShell output; anything but a volume
// GUID path is refused before it reaches SetVolumeMountPointW.
func TestAssignTemporaryLetter_RefusesNonVolumePath(t *testing.T) {
	for _, bad := range []string{"", `C:\`, `\\?\Volume{not-a-guid}\`, `\\?\Volume{0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9}`} {
		if letter, _, err := assignTemporaryLetter(bad); err == nil {
			t.Errorf("assignTemporaryLetter(%q) = %q, want an error", bad, letter)
		}
	}
}
