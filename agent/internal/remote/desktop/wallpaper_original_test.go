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

// #15618: the profile's value is the user's to write, so only a path in their
// own profile or a shared system location is taken as the original.
func TestVettedProfileWallpaper(t *testing.T) {
	useLegacyWallpaperScope(t, legacyTestProfile)
	for _, tc := range []struct {
		name, path, want string
	}{
		{"in the user's profile", `C:\Users\ann\Pictures\a.jpg`, `C:\Users\ann\Pictures\a.jpg`},
		{"network path", `\\server\share\a.jpg`, ""},
		{"another user's profile", `C:\Users\bob\Pictures\a.jpg`, ""},
	} {
		if got := vettedProfileWallpaper(legacyTestOwner, tc.path); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
