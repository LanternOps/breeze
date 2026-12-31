package desktop

import "testing"

// winPixelFromAbsolute is how Windows maps a normalized MOUSEEVENTF_ABSOLUTE
// value back to a pixel: value*size/65536, rounded down.
func winPixelFromAbsolute(abs int32, origin, size int) int {
	return origin + int(int64(abs)*int64(size)/65536)
}

// #15188: every pixel of the virtual screen must come back as itself. One too
// low at the edge between two displays is a click on the other display.
func TestWinAbsoluteCoordMapsEveryPixelToItself(t *testing.T) {
	sizes := []int{
		// Common widths and heights.
		800, 900, 1024, 1050, 1080, 1200, 1280, 1366, 1440, 1536, 1600, 1680,
		1920, 2048, 2160, 2256, 2560, 2736, 2880, 3000, 3440, 3840, 5120, 7680,
		// Displays side by side.
		3520, 4160, 4480,
		// Odd ones.
		801, 1023, 1367, 1921, 2561, 3333, 4099, 5119, 7679,
	}
	origins := []int{0, -1, -1080, -1600, -1920, -2561, 1600}
	for _, size := range sizes {
		for _, origin := range origins {
			wrong, first, firstGot := 0, 0, 0
			for v := origin; v < origin+size; v++ {
				abs := winAbsoluteCoord(v, origin, size)
				if abs < 0 || abs > 65535 {
					t.Fatalf("size %d origin %d: pixel %d = %d, outside 0 to 65535", size, origin, v, abs)
				}
				if got := winPixelFromAbsolute(abs, origin, size); got != v {
					if wrong == 0 {
						first, firstGot = v, got
					}
					wrong++
				}
			}
			if wrong > 0 {
				t.Errorf("size %d origin %d: %d of %d pixels move, first %d arrives at %d", size, origin, wrong, size, first, firstGot)
			}
		}
	}
}

// The case seen in the lab: a 2560 px display right of a 1600 px one.
func TestWinAbsoluteCoordFirstColumnOfRightDisplay(t *testing.T) {
	const size = 1600 + 2560
	if got := winPixelFromAbsolute(winAbsoluteCoord(1600, 0, size), 0, size); got != 1600 {
		t.Fatalf("x 1600 arrives at %d, want 1600", got)
	}
}

func TestWinAbsoluteCoordClampsToVirtualScreen(t *testing.T) {
	for _, tc := range []struct {
		name            string
		v, origin, size int
		want            int32
	}{
		{"first pixel", 0, 0, 1920, 0},
		{"last pixel", 1919, 0, 1920, 65502},
		{"one before", -1, 0, 1920, 0},
		{"far before", -100000, 0, 1920, 0},
		{"one past", 1920, 0, 1920, 65502},
		{"far past", 100000, 0, 1920, 65502},
		{"negative origin, first pixel", -1920, -1920, 3840, 0},
		{"negative origin, one before", -1921, -1920, 3840, 0},
		{"negative origin, last pixel", 1919, -1920, 3840, 65519},
		{"negative origin, one past", 1920, -1920, 3840, 65519},
		{"single pixel", 5, 0, 1, 0},
	} {
		if got := winAbsoluteCoord(tc.v, tc.origin, tc.size); got != tc.want {
			t.Errorf("%s: winAbsoluteCoord(%d, %d, %d) = %d, want %d", tc.name, tc.v, tc.origin, tc.size, got, tc.want)
		}
	}
}
