package clipboard

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image/color"
	"image/png"
	"testing"
	"time"
)

// testDIB builds a CF_DIB block: header, then extra (masks or color table),
// then the pixel rows as stored.
func testDIB(headerSize int, width, height int32, bpp uint16, compression uint32, extra, pixels []byte) []byte {
	h := make([]byte, headerSize)
	le := binary.LittleEndian
	le.PutUint32(h, uint32(headerSize))
	le.PutUint32(h[4:], uint32(width))
	le.PutUint32(h[8:], uint32(height))
	le.PutUint16(h[12:], 1)
	le.PutUint16(h[14:], bpp)
	le.PutUint32(h[16:], compression)
	return append(append(h, extra...), pixels...)
}

func words(v ...uint32) []byte {
	var b []byte
	for _, w := range v {
		b = binary.LittleEndian.AppendUint32(b, w)
	}
	return b
}

var (
	testRed   = color.NRGBA{R: 255, A: 255}
	testGreen = color.NRGBA{G: 255, A: 255}
	testBlue  = color.NRGBA{B: 255, A: 255}
	testWhite = color.NRGBA{R: 255, G: 255, B: 255, A: 255}
)

func TestDIBToPNG(t *testing.T) {
	masks := words(0x00FF0000, 0x0000FF00, 0x000000FF)
	v5 := func(dib []byte, alpha uint32) []byte {
		copy(dib[40:], words(0x00FF0000, 0x0000FF00, 0x000000FF, alpha))
		return dib
	}
	cases := []struct {
		name string
		dib  []byte
		want [][]color.NRGBA
	}{
		{
			name: "24-bit bottom-up with row padding",
			// Stored bottom row first; 3 pixels = 9 bytes, padded to 12.
			dib: testDIB(40, 3, 2, 24, dibRGB, nil, []byte{
				255, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 0,
				0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 0, 0,
			}),
			want: [][]color.NRGBA{{testRed, testGreen, testBlue}, {testBlue, testWhite, testBlue}},
		},
		{
			name: "32-bit top-down ignores the unused byte",
			dib:  testDIB(40, 2, -1, 32, dibRGB, nil, []byte{0, 0, 255, 0, 0, 255, 0, 0}),
			want: [][]color.NRGBA{{testRed, testGreen}},
		},
		{
			name: "32-bit masks after a 40-byte header",
			dib:  testDIB(40, 2, 1, 32, dibBitfields, masks, words(0x00FF0000, 0x000000FF)),
			want: [][]color.NRGBA{{testRed, testBlue}},
		},
		{
			name: "V5 header with alpha",
			dib:  v5(testDIB(124, 2, 1, 32, dibBitfields, nil, words(0xFFFF0000, 0x80FF0000)), 0xFF000000),
			want: [][]color.NRGBA{{testRed, {R: 255, A: 128}}},
		},
		{
			name: "V5 header with alpha never filled in",
			dib:  v5(testDIB(124, 1, 1, 32, dibBitfields, nil, words(0x00FF0000)), 0xFF000000),
			want: [][]color.NRGBA{{testRed}},
		},
		{
			name: "16-bit 555",
			dib:  testDIB(40, 2, 1, 16, dibRGB, nil, []byte{0x00, 0x7C, 0xE0, 0x03}),
			want: [][]color.NRGBA{{testRed, testGreen}},
		},
		{
			name: "8-bit color table",
			// Color table entries are blue, green, red, unused.
			dib: testDIB(40, 2, 1, 8, dibRGB,
				append([]byte{0, 0, 255, 0, 255, 0, 0, 0}, make([]byte, 254*4)...), []byte{1, 0, 0, 0}),
			want: [][]color.NRGBA{{testBlue, testRed}},
		},
		{
			name: "1-bit color table",
			dib:  testDIB(40, 2, 1, 1, dibRGB, []byte{0, 0, 255, 0, 255, 255, 255, 0}, []byte{0x40, 0, 0, 0}),
			want: [][]color.NRGBA{{testRed, testWhite}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			content, err := contentFromDIB(tc.dib, nil)
			if err != nil {
				t.Fatal(err)
			}
			if content.Type != ContentTypeImage || content.ImageFormat != "png" || !content.fromBitmap {
				t.Fatalf("content = %s/%s fromBitmap=%v", content.Type, content.ImageFormat, content.fromBitmap)
			}
			img, err := png.Decode(bytes.NewReader(content.Image))
			if err != nil {
				t.Fatal(err)
			}
			if got := img.Bounds(); got.Dx() != len(tc.want[0]) || got.Dy() != len(tc.want) {
				t.Fatalf("size = %v", got)
			}
			for y, row := range tc.want {
				for x, want := range row {
					if got := color.NRGBAModel.Convert(img.At(x, y)); got != want {
						t.Errorf("pixel %d,%d = %v, want %v", x, y, got, want)
					}
				}
			}
		})
	}
}

func TestDIBRejectsBadInput(t *testing.T) {
	cases := map[string][]byte{
		"empty":             nil,
		"short header":      make([]byte, 39),
		"zero size":         testDIB(40, 0, 1, 32, dibRGB, nil, nil),
		"huge size":         testDIB(40, 1<<20, 1<<20, 32, dibRGB, nil, nil),
		"most negative":     testDIB(40, 1, -1<<31, 32, dibRGB, nil, nil),
		"truncated pixels":  testDIB(40, 4, 4, 32, dibRGB, nil, make([]byte, 63)),
		"truncated masks":   testDIB(40, 1, 1, 32, dibBitfields, nil, nil),
		"truncated palette": testDIB(40, 1, 1, 8, dibRGB, nil, make([]byte, 8)),
		"compressed":        testDIB(40, 1, 1, 8, 1, nil, make([]byte, 2048)),
		"odd bit depth":     testDIB(40, 1, 1, 7, dibRGB, nil, make([]byte, 4)),
	}
	for name, dib := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := contentFromDIB(dib, nil)
			if !errors.Is(err, ErrNoSupportedFormat) || errors.Is(err, ErrFormatUnreadable) {
				t.Fatalf("err = %v, want only ErrNoSupportedFormat", err)
			}
			// Nor is it copied out of the clipboard.
			if _, ok := copyDIB(dib); ok {
				t.Fatal("copyDIB accepted it")
			}
		})
	}
}

func TestDIBKeepsAnEarlierReadFailure(t *testing.T) {
	_, err := contentFromDIB(nil, errors.New("png: render timed out"))
	if !errors.Is(err, ErrFormatUnreadable) {
		t.Fatalf("err = %v, want ErrFormatUnreadable", err)
	}
}

func TestCopyDIBLeavesTrailingBytes(t *testing.T) {
	dib := testDIB(40, 2, 1, 32, dibRGB, nil, make([]byte, 8))
	block := append(append([]byte(nil), dib...), make([]byte, 4096)...)
	got, ok := copyDIB(block)
	if !ok || !bytes.Equal(got, dib) {
		t.Fatalf("copied %d bytes, ok=%v, want %d", len(got), ok, len(dib))
	}
	got[0] = 0
	if block[0] == 0 {
		t.Fatal("copy shares the clipboard's memory")
	}
}

func FuzzDIBToPNG(f *testing.F) {
	f.Add(testDIB(40, 2, 1, 32, dibRGB, nil, make([]byte, 8)))
	f.Add(testDIB(124, 2, 2, 16, dibBitfields, nil, make([]byte, 8)))
	f.Add(testDIB(40, 4, 1, 4, dibRGB, make([]byte, 64), make([]byte, 4)))
	f.Fuzz(func(t *testing.T, dib []byte) {
		if len(dib) >= 12 {
			w := int64(int32(binary.LittleEndian.Uint32(dib[4:])))
			h := int64(int32(binary.LittleEndian.Uint32(dib[8:])))
			if w*h > 1<<16 || w*h < -(1<<16) {
				t.Skip("large images only slow the fuzzer down")
			}
		}
		_, _ = dibToPNG(dib)
	})
}

// A bitmap that cannot be converted is a settled state: the viewer is told the
// remote clipboard changed, and the next polls do not read it again.
func TestWatchReadsABadBitmapOnce(t *testing.T) {
	p := &counterProvider{content: Content{Type: ContentTypeText, Text: "baseline"}, count: 1}
	_, sender := startCounterWatch(t, p, 2*time.Millisecond, true)
	waitUntil(t, "baseline", 2*time.Second, func() bool { return p.polls() == 1 })

	_, err := contentFromDIB(testDIB(40, 1, 1, 7, dibRGB, nil, make([]byte, 4)), nil)
	p.copyUnreadable(err)
	waitUntil(t, "unsupported notice", 2*time.Second, func() bool { return len(sender.ofType("unsupported")) == 1 })
	time.Sleep(60 * time.Millisecond)
	if n := p.polls(); n != 2 {
		t.Fatalf("read the clipboard %d times, want 2", n)
	}
}
