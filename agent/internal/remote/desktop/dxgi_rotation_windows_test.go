//go:build windows && !cgo

package desktop

import (
	"bytes"
	"image"
	"runtime"
	"testing"
	"unsafe"
)

func TestDXGIReadRotated(t *testing.T) {
	for _, tc := range []struct {
		name          string
		rotation      uint32
		w, h, padding int
		align         bool
		want          []byte
	}{
		{"180 trim to even", 3, 3, 3, 12, true, []byte{9, 8, 6, 5}},
		{"180 trim column", 3, 3, 2, 4, true, []byte{6, 5, 3, 2}},
		{"180 trim row", 3, 2, 3, 0, true, []byte{6, 5, 4, 3}},
		{"180 square", 3, 2, 2, 0, false, []byte{4, 3, 2, 1}},
		{"180 pitched", 3, 3, 2, 16, false, []byte{6, 5, 4, 3, 2, 1}},
		{"180 center pixel", 3, 3, 3, 4, false, []byte{9, 8, 7, 6, 5, 4, 3, 2, 1}},
		{"180 single column", 3, 1, 3, 8, false, []byte{3, 2, 1}},
		{"180 single row", 3, 3, 1, 0, false, []byte{3, 2, 1}},
		{"90 pitched", 2, 3, 2, 4, false, []byte{4, 1, 5, 2, 6, 3}},
		{"270 pitched", 4, 3, 2, 4, false, []byte{3, 6, 2, 5, 1, 4}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			c := &dxgiCapturer{rotation: tc.rotation, texWidth: tc.w, texHeight: tc.h, width: tc.w, height: tc.h}
			if tc.rotation != 3 {
				c.width, c.height = tc.h, tc.w
			}
			if tc.align {
				c.width, c.height = AlignEven(c.width, c.height)
			}
			if len(tc.want) != c.width*c.height {
				t.Fatal("invalid test dimensions")
			}
			// Unique channels catch accidental byte reversal or alpha loss.
			pixel := func(n byte) [4]byte { return [4]byte{n, n + 20, n + 40, 255 - n} }
			pitch := tc.w*4 + tc.padding
			src := bytes.Repeat([]byte{0xab}, pitch*tc.h)
			for i := range tc.w * tc.h {
				p := pixel(byte(i + 1))
				copy(src[(i/tc.w)*pitch+(i%tc.w)*4:], p[:])
			}
			img := image.NewRGBA(image.Rect(0, 0, c.width, c.height))
			var pin runtime.Pinner
			pin.Pin(&src[0])
			defer pin.Unpin()
			c.readRotated(uintptr(unsafe.Pointer(&src[0])), pitch, img)
			for i, n := range tc.want {
				if got, want := [4]byte(img.Pix[4*i:]), pixel(n); got != want {
					t.Fatalf("pixel %d: got %v, want %v", i, got, want)
				}
			}
		})
	}
}

func TestDXGIRotationRequired(t *testing.T) {
	for _, tc := range []struct {
		rotation uint32
		want     bool
	}{
		{0, false}, {1, false}, {2, true}, {3, true}, {4, true},
	} {
		c := &dxgiCapturer{rotation: tc.rotation}
		if got := c.needsRotation(); got != tc.want {
			t.Errorf("rotation %d: got %v, want %v", tc.rotation, got, tc.want)
		}
	}
}
