package tools

import (
	"image"
	"image/color"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// Displays wider than the picture the AI gets (#15114).
var wideDisplays = []image.Point{{X: 2560, Y: 1440}, {X: 3840, Y: 2160}, {X: 3440, Y: 1440}}

func originAt(o image.Point) func(int) (int, int, error) {
	return func(int) (int, int, error) { return o.X, o.Y, nil }
}

func clickAt(monitor, x, y int) map[string]any {
	return map[string]any{"action": "left_click", "x": x, "y": y, "monitor": monitor}
}

func landedOnce(t *testing.T, in *windowsInput, res CommandResult) image.Point {
	t.Helper()
	if res.Status != "completed" || len(in.landed) != 1 {
		t.Fatalf("status %q, error %q, landed %v", res.Status, res.Error, in.landed)
	}
	return in.landed[0]
}

// The picture is made by the real encoder path, and the position the AI reads
// off it must land on the pixel the picture shows there, corners included.
func TestComputerActionScalesFromThePicture(t *testing.T) {
	for _, size := range wideDisplays {
		resp, err := encodeScreenshotResponse(image.NewRGBA(image.Rectangle{Max: size}), size.X, size.Y, 0)
		if err != nil {
			t.Fatal(err)
		}
		if resp.Width >= size.X || resp.Height >= size.Y {
			t.Fatalf("%v: picture %dx%d was not shrunk", size, resp.Width, resp.Height)
		}
		stubFrameSizes(t, fixedSize(size.X, size.Y), unreadableSize)
		for monitor, origin := range []image.Point{{}, {X: 1920, Y: 200}, {X: -3840, Y: -300}} {
			display := image.Rectangle{Max: size}.Add(origin)
			for _, p := range []image.Point{
				{}, {X: resp.Width - 1}, {Y: resp.Height - 1}, {X: resp.Width - 1, Y: resp.Height - 1},
				{X: resp.Width / 2, Y: resp.Height / 2},
			} {
				in, res := runWithFrameSizes(t, "windows", false, originAt(origin), clickAt(monitor, p.X, p.Y))
				got := landedOnce(t, in, res)
				// The source pixel ScaleImageFast copies into p.
				want := image.Pt(p.X*size.X/resp.Width, p.Y*size.Y/resp.Height).Add(origin)
				if got != want || !got.In(display) {
					t.Errorf("%v at %v: picture %v landed at %v, want %v", size, origin, p, got, want)
				}
			}
		}
	}
}

func TestComputerActionScaledPositions(t *testing.T) {
	for _, tc := range []struct {
		name    string
		size    frameSize
		payload map[string]any
		want    image.Point
	}{
		{"2560x1440", fixedSize(2560, 1440), clickAt(0, 960, 540), image.Pt(1280, 720)},
		{"3840x2160", fixedSize(3840, 2160), clickAt(0, 960, 540), image.Pt(1920, 1080)},
		{"3440x1440", fixedSize(3440, 1440), clickAt(0, 960, 401), image.Pt(1720, 719)},
		{"past the picture", fixedSize(3840, 2160), clickAt(0, 5000, 5000), image.Pt(3838, 2158)},
		{"before the picture", fixedSize(3840, 2160), clickAt(0, -5, -5), image.Pt(0, 0)},
		{"1920 wide is not shrunk", fixedSize(1920, 1200), clickAt(0, 1919, 1199), image.Pt(1919, 1199)},
		{"tall and narrow is not shrunk", fixedSize(1440, 2560), clickAt(0, 1439, 2559), image.Pt(1439, 2559)},
		{"small display keeps any position", fixedSize(1280, 800), clickAt(0, 1500, 900), image.Pt(1500, 900)},
		{"size unknown", unreadableSize, clickAt(0, 960, 540), image.Pt(960, 540)},
	} {
		stubFrameSizes(t, tc.size, unreadableSize)
		for _, goos := range []string{"windows", "darwin", "linux"} {
			prev := screenOrigin
			screenOrigin = func(int) (int, int) { return 0, 0 }
			in, res := runWithFrameSizes(t, goos, false, originAt(image.Point{}), tc.payload)
			screenOrigin = prev
			if got := landedOnce(t, in, res); got != tc.want {
				t.Errorf("%s on %s: landed at %v, want %v", tc.name, goos, got, tc.want)
			}
		}
	}
}

func TestComputerActionScalesEveryPointerAction(t *testing.T) {
	stubFrameSizes(t, fixedSize(2560, 1440), unreadableSize)
	want := image.Pt(4480, 920)
	for _, action := range pointerActionNames {
		payload := clickAt(1, 960, 540)
		payload["action"] = action
		in, res := runWithFrameSizes(t, "windows", false, originAt(image.Pt(3200, 200)), payload)
		if res.Status != "completed" || len(in.landed) == 0 {
			t.Fatalf("%s: %+v", action, res)
		}
		for _, p := range in.landed {
			if p != want {
				t.Errorf("%s landed at %v, want %v", action, p, want)
			}
		}
	}
}

func TestComputerActionExplicitCoordinateSpaceWins(t *testing.T) {
	stubFrameSizes(t, fixedSize(2560, 1440), unreadableSize)
	for _, tc := range []struct {
		w, h int
		in   image.Point
		want image.Point
	}{
		{1280, 720, image.Pt(640, 360), image.Pt(1280, 720)},
		{1280, 720, image.Pt(1279, 719), image.Pt(2558, 1438)},
		{2560, 1440, image.Pt(2000, 1000), image.Pt(2000, 1000)}, // screen space already
	} {
		payload := clickAt(0, tc.in.X, tc.in.Y)
		payload["coordinateSpaceWidth"], payload["coordinateSpaceHeight"] = tc.w, tc.h
		in, res := runWithFrameSizes(t, "windows", false, originAt(image.Point{}), payload)
		if got := landedOnce(t, in, res); got != tc.want {
			t.Errorf("%dx%d: %v landed at %v, want %v", tc.w, tc.h, tc.in, got, tc.want)
		}
	}
}

// A secure desktop is pictured from the primary display whatever display was
// asked for, so its size is the one to scale with, and no origin is added.
func TestComputerActionOnSecureDesktopScalesWithThePrimaryDisplay(t *testing.T) {
	for _, tc := range []struct {
		name             string
		display, primary frameSize
		want             image.Point
	}{
		{"wide primary", fixedSize(1280, 800), fixedSize(3840, 2160), image.Pt(1920, 1080)},
		{"wide display, small primary", fixedSize(3840, 2160), fixedSize(1920, 1080), image.Pt(960, 540)},
		{"primary unknown", fixedSize(3840, 2160), unreadableSize, image.Pt(960, 540)},
	} {
		stubFrameSizes(t, tc.display, tc.primary)
		for monitor := range 2 {
			in, res := runWithFrameSizes(t, "windows", true, originAt(image.Pt(1920, 200)), clickAt(monitor, 960, 540))
			if got := landedOnce(t, in, res); got != tc.want {
				t.Errorf("%s, display %d: landed at %v, want %v", tc.name, monitor, got, tc.want)
			}
		}
	}
}

// An action without a position does not read the display size.
func TestComputerActionWithoutPositionReadsNoSize(t *testing.T) {
	size := func(int) (int, int, error) {
		t.Error("display size read")
		return 3840, 2160, nil
	}
	stubFrameSizes(t, size, size)
	in, res := runWithFrameSizes(t, "windows", false, originAt(image.Point{}), map[string]any{"action": "key", "key": "enter"})
	if res.Status != "completed" || len(in.keys) != 1 {
		t.Errorf("%+v, keys %v", res, in.keys)
	}
}

// pictureSize must predict the encoder's picture for every width, including
// those where 1920/width rounds the picture to 1919.
func TestPictureSizeMatchesTheEncodedPicture(t *testing.T) {
	for _, tc := range [][4]int{
		{1920, 1200, 1920, 1200}, {2560, 1440, 1920, 1080}, {3840, 2160, 1920, 1080},
		{3440, 1440, 1920, 803}, {2148, 1440, 1919, 1287},
	} {
		if w, h, _ := pictureSize(tc[0], tc[1]); w != tc[2] || h != tc[3] {
			t.Errorf("%dx%d: picture %dx%d, want %dx%d", tc[0], tc[1], w, h, tc[2], tc[3])
		}
	}
	for w := 1900; w <= 5200; w++ {
		img := image.NewRGBA(image.Rect(0, 0, w, 2))
		picW, picH, factor := pictureSize(w, 2)
		if factor < 1 {
			img = desktop.ScaleImageFast(img, factor)
		}
		if b := img.Bounds(); b.Dx() != picW || b.Dy() != picH {
			t.Fatalf("width %d: pictureSize %dx%d, picture %v", w, picW, picH, b)
		}
		if picW > maxPictureWidth {
			t.Fatalf("width %d: picture is %d wide", w, picW)
		}
	}
}

// GDI reports an odd primary size but delivers the even frame. The picture
// size must come from the frame.
func TestEncodeScreenshotResponseSizesThePictureFromTheFrame(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 2560, 1600))
	img.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	resp, err := encodeScreenshotResponse(img, 2561, 1601, 0)
	if err != nil {
		t.Fatal(err)
	}
	if w, h, _ := pictureSize(2560, 1600); resp.Width != w || resp.Height != h || w != 1920 || h != 1200 {
		t.Errorf("picture %dx%d, want %dx%d", resp.Width, resp.Height, w, h)
	}
}

func TestComputerActionUnreadableSizeStillRefusesUnreadableOrigin(t *testing.T) {
	stubFrameSizes(t, unreadableSize, unreadableSize)
	in, res := runWithFrameSizes(t, "windows", false, unreadableSize, clickAt(1, 5, 6))
	if res.Status != "failed" || !strings.Contains(res.Error, "display 1") || len(in.landed) != 0 {
		t.Errorf("%+v, landed %v", res, in.landed)
	}
}
