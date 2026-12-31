package desktop

import "testing"

// #15618: an empty current wallpaper is not taken as the original while the
// profile still names one.
func TestOriginalWallpaperPath(t *testing.T) {
	for _, tc := range []struct {
		name, current, profile, want string
	}{
		{"current wins", `C:\a.jpg`, `C:\b.jpg`, `C:\a.jpg`},
		{"left black, profile has the picture", "", `C:\b.jpg`, `C:\b.jpg`},
		{"plain color desktop", "", "", ""},
	} {
		got := originalWallpaperPath(tc.current, func() string { return tc.profile })
		if got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
