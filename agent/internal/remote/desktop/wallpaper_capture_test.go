package desktop

import "testing"

func TestCheckMacOSWallpaperRestorable(t *testing.T) {
	tests := []struct {
		name string
		path string
		ok   bool
	}{
		{"picture file", "/Users/a/Pictures/beach.jpg", true},
		{"built-in picture", "/System/Library/Desktop Pictures/Sonoma.heic", true},
		{"no picture", "", false},
		{"default placeholder", "/System/Library/CoreServices/DefaultDesktop.heic", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := checkMacOSWallpaperRestorable(tt.path); (err == nil) != tt.ok {
				t.Fatalf("checkMacOSWallpaperRestorable(%q) = %v, want ok=%v", tt.path, err, tt.ok)
			}
		})
	}
}
