//go:build windows

package desktop

import "testing"

// #15100: with a display left of and above the primary one the virtual screen
// starts at a negative position, which GetSystemMetrics may return with the
// upper half of the register zero.
func TestRefreshScreenMetricsReadsNegativeOrigin(t *testing.T) {
	prev := rawSystemMetric
	t.Cleanup(func() { rawSystemMetric = prev })
	left, top := int32(-1920), int32(-300)
	rawSystemMetric = func(index uintptr) uintptr {
		return map[uintptr]uintptr{
			SM_XVIRTUALSCREEN:  uintptr(uint32(left)),
			SM_YVIRTUALSCREEN:  uintptr(uint32(top)),
			SM_CXVIRTUALSCREEN: 3840,
			SM_CYVIRTUALSCREEN: 1380,
		}[index]
	}

	h := &WindowsInputHandler{}
	h.RefreshScreenGeometry()
	if h.cachedVX != -1920 || h.cachedVY != -300 || h.cachedCW != 3840 || h.cachedCH != 1380 {
		t.Fatalf("virtual screen = %d,%d %dx%d, want -1920,-300 3840x1380", h.cachedVX, h.cachedVY, h.cachedCW, h.cachedCH)
	}
	if x, y, ok := h.screenToAbsolute(-1920, -300); !ok || x != 0 || y != 0 {
		t.Fatalf("top-left corner = %d,%d (ok %v), want 0,0", x, y, ok)
	}
	// Bottom-right corner: ceil(3839*65536/3840), ceil(1379*65536/1380). The
	// different sizes also catch x and y being swapped.
	if x, y, ok := h.screenToAbsolute(1919, 1079); !ok || x != 65519 || y != 65489 {
		t.Fatalf("bottom-right corner = %d,%d (ok %v), want 65519,65489", x, y, ok)
	}
}
