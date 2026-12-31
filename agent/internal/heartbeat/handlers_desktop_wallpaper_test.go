package heartbeat

import "testing"

func TestKeepWallpaperFromPayload(t *testing.T) {
	tests := []struct {
		name    string
		payload map[string]any
		want    bool
	}{
		{"absent", map[string]any{}, false},
		{"blank", map[string]any{"blankWallpaper": true}, false},
		{"keep", map[string]any{"blankWallpaper": false}, true},
		{"wrong type", map[string]any{"blankWallpaper": "false"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := keepWallpaperFromPayload(tt.payload); got != tt.want {
				t.Fatalf("keepWallpaperFromPayload = %v, want %v", got, tt.want)
			}
			if got := parseDesktopSessionPolicy(tt.payload).KeepWallpaper; got != tt.want {
				t.Fatalf("policy.KeepWallpaper = %v, want %v", got, tt.want)
			}
		})
	}
}
