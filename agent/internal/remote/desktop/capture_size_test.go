package desktop

import (
	"errors"
	"image"
	"testing"
)

func TestWindowsCaptureSize(t *testing.T) {
	// Index 1 is missing: an output that is not part of the desktop.
	monitors := []MonitorInfo{
		{Index: 0, Width: 2560, Height: 1440},
		{Index: 2, Width: 1440, Height: 2560, X: 2560}, // rotated
		{Index: 3, Width: 2561, Height: 1601, X: 4000}, // odd
	}
	primary := func() (int, int, error) { return 1366, 768, nil }
	listErr := errors.New("D3D11CreateDevice failed")

	for _, tc := range []struct {
		name     string
		monitors []MonitorInfo
		listErr  error
		index    int
		w, h     int // 0 = an error
	}{
		{"listed", monitors, nil, 0, 2560, 1440},
		{"rotated", monitors, nil, 2, 1440, 2560},
		{"odd size is the even frame", monitors, nil, 3, 2560, 1600},
		{"unknown display is not another one's size", monitors, nil, 1, 0, 0},
		{"display 0 not listed is captured from the primary", monitors[1:], nil, 0, 1366, 768},
		{"no list, display 0", nil, listErr, 0, 1366, 768},
		{"no list, display 1", nil, listErr, 1, 0, 0},
	} {
		w, h, err := windowsCaptureSize(tc.monitors, tc.listErr, tc.index, primary)
		if w != tc.w || h != tc.h || (err != nil) != (tc.w == 0) {
			t.Errorf("%s: got %dx%d, %v; want %dx%d", tc.name, w, h, err, tc.w, tc.h)
		}
	}
}

// ScaledSize must predict what ScaleImageFast returns, also where the factor
// rounds the width down by one pixel.
func TestScaledSizeMatchesScaleImageFast(t *testing.T) {
	for w := 1; w <= 5200; w += 7 {
		for _, h := range []int{1, 3} {
			factor := 1920.0 / float64(w)
			got := ScaleImageFast(image.NewRGBA(image.Rect(0, 0, w, h)), factor).Bounds()
			if sw, sh := ScaledSize(w, h, factor); sw != got.Dx() || sh != got.Dy() {
				t.Fatalf("%dx%d: ScaledSize %dx%d, image %dx%d", w, h, sw, sh, got.Dx(), got.Dy())
			}
		}
	}
}
