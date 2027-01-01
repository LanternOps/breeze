package clipboard

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/png"
	"math/bits"
)

// A Windows CF_DIB block is a BITMAPINFOHEADER (or a longer V4/V5 header),
// optional color masks, an optional color table, then the pixel rows.
const (
	dibInfoHeaderSize = 40
	dibRGB            = 0
	dibBitfields      = 3
	// maxDIBPixels bounds the decode buffer; an 8K screen is 33 million.
	maxDIBPixels = 40_000_000
)

// contentFromDIB converts a CF_DIB block to PNG image content. A bitmap that
// cannot be converted never will be, so it is unsupported content and the
// watcher does not read it again. earlier is a failed read of a better format:
// when set, it stands, and the clipboard stays unknown.
func contentFromDIB(dib []byte, earlier error) (Content, error) {
	data, err := dibToPNG(dib)
	if err != nil {
		clipboardLog.Debug("bitmap not converted", "error", err.Error())
		return Content{}, noContentError(earlier)
	}
	return Content{Type: ContentTypeImage, Image: data, ImageFormat: "png", fromBitmap: true}, nil
}

// copyDIB copies the bitmap out of block, the clipboard's own memory. The
// header and size are checked first, so an oversized or broken bitmap is never
// copied, and bytes past the pixel rows are left behind.
func copyDIB(block []byte) ([]byte, bool) {
	layout, err := parseDIB(block)
	if err != nil {
		clipboardLog.Debug("bitmap not copied", "error", err.Error())
		return nil, false
	}
	return bytes.Clone(block[:layout.end]), true
}

func dibToPNG(dib []byte) ([]byte, error) {
	img, err := decodeDIB(dib)
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// dibLayout is where things are in a CF_DIB block that passed the checks.
type dibLayout struct {
	width, height, bpp, stride int
	bottomUp                   bool
	red, green, blue, alpha    uint32
	table, pixels, end         uint64 // color table, pixel rows, past the rows
}

// parseDIB checks the header and sizes of a CF_DIB block without reading any
// pixel or allocating.
func parseDIB(dib []byte) (dibLayout, error) {
	var none dibLayout
	if len(dib) < dibInfoHeaderSize {
		return none, errors.New("bitmap: header truncated")
	}
	le := binary.LittleEndian
	headerSize := uint64(le.Uint32(dib))
	width := int(int32(le.Uint32(dib[4:])))
	height := int(int32(le.Uint32(dib[8:])))
	bpp := int(le.Uint16(dib[14:]))
	compression := le.Uint32(dib[16:])
	colorsUsed := uint64(le.Uint32(dib[32:]))

	// A positive height means the rows are stored bottom-up.
	bottomUp := height > 0
	if height < 0 {
		height = -height
	}
	if headerSize < dibInfoHeaderSize || headerSize > uint64(len(dib)) {
		return none, fmt.Errorf("bitmap: unsupported header size %d", headerSize)
	}
	if width <= 0 || height <= 0 || width > maxDIBPixels/height {
		return none, fmt.Errorf("bitmap: unsupported size %dx%d", width, height)
	}
	switch bpp {
	case 1, 4, 8, 16, 24, 32:
	default:
		return none, fmt.Errorf("bitmap: unsupported bit depth %d", bpp)
	}

	offset := headerSize
	var red, green, blue, alpha uint32
	switch bpp {
	case 16:
		red, green, blue = 0x7C00, 0x03E0, 0x001F
	case 32:
		red, green, blue = 0x00FF0000, 0x0000FF00, 0x000000FF
	}
	switch compression {
	case dibRGB:
	case dibBitfields:
		if bpp != 16 && bpp != 32 {
			return none, fmt.Errorf("bitmap: color masks with bit depth %d", bpp)
		}
		// The masks are at byte 40: part of a longer header, or right after
		// a 40-byte one.
		if len(dib) < dibInfoHeaderSize+12 {
			return none, errors.New("bitmap: color masks truncated")
		}
		red, green, blue = le.Uint32(dib[40:]), le.Uint32(dib[44:]), le.Uint32(dib[48:])
		if headerSize == dibInfoHeaderSize {
			offset += 12
		}
		if headerSize >= 56 {
			alpha = le.Uint32(dib[52:])
		}
	default:
		return none, fmt.Errorf("bitmap: unsupported compression %d", compression)
	}

	if bpp <= 8 {
		if colorsUsed == 0 || colorsUsed > 1<<bpp {
			colorsUsed = 1 << bpp
		}
	}
	tableEnd := offset + colorsUsed*4
	if tableEnd > uint64(len(dib)) {
		return none, errors.New("bitmap: color table truncated")
	}

	stride := (width*bpp + 31) / 32 * 4
	if uint64(stride)*uint64(height) > uint64(len(dib))-tableEnd {
		return none, errors.New("bitmap: pixel data truncated")
	}
	return dibLayout{
		width: width, height: height, bpp: bpp, stride: stride, bottomUp: bottomUp,
		red: red, green: green, blue: blue, alpha: alpha,
		table: offset, pixels: tableEnd, end: tableEnd + uint64(stride)*uint64(height),
	}, nil
}

func decodeDIB(dib []byte) (*image.NRGBA, error) {
	layout, err := parseDIB(dib)
	if err != nil {
		return nil, err
	}
	le := binary.LittleEndian
	width, height, bpp, stride := layout.width, layout.height, layout.bpp, layout.stride
	bottomUp := layout.bottomUp
	red, green, blue, alpha := layout.red, layout.green, layout.blue, layout.alpha
	var palette []byte
	if bpp <= 8 {
		palette = dib[layout.table:layout.pixels]
	}
	pixels := dib[layout.pixels:]

	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	anyAlpha := false
	for y := range height {
		srcY := y
		if bottomUp {
			srcY = height - 1 - y
		}
		row := pixels[srcY*stride:][:stride]
		out := img.Pix[y*img.Stride:][:width*4]
		for x := range width {
			px := out[x*4:][:4]
			px[3] = 0xFF
			switch bpp {
			case 1, 4, 8:
				perByte := 8 / bpp
				shift := 8 - bpp*(x%perByte+1)
				index := int(row[x/perByte]>>shift) & (1<<bpp - 1)
				if index*4 >= len(palette) {
					return nil, errors.New("bitmap: color index out of range")
				}
				px[0], px[1], px[2] = palette[index*4+2], palette[index*4+1], palette[index*4]
			case 24:
				px[0], px[1], px[2] = row[x*3+2], row[x*3+1], row[x*3]
			default:
				var v uint32
				if bpp == 16 {
					v = uint32(le.Uint16(row[x*2:]))
				} else {
					v = le.Uint32(row[x*4:])
				}
				px[0], px[1], px[2] = maskChannel(v, red), maskChannel(v, green), maskChannel(v, blue)
				// Without an alpha mask the spare byte is unused, often zero.
				if alpha != 0 {
					px[3] = maskChannel(v, alpha)
					anyAlpha = anyAlpha || px[3] != 0
				}
			}
		}
	}
	// An alpha channel that is zero everywhere was never filled in.
	if alpha != 0 && !anyAlpha {
		for i := 3; i < len(img.Pix); i += 4 {
			img.Pix[i] = 0xFF
		}
	}
	return img, nil
}

// maskChannel extracts the bits of v selected by mask, scaled to 0-255.
func maskChannel(v, mask uint32) uint8 {
	if mask == 0 {
		return 0
	}
	shift := bits.TrailingZeros32(mask)
	top := uint64(mask >> shift)
	return uint8((uint64((v&mask)>>shift)*255 + top/2) / top)
}
