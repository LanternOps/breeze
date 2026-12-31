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

// contentFromDIB converts a CF_DIB block to PNG image content.
func contentFromDIB(dib []byte) (Content, error) {
	data, err := dibToPNG(dib)
	if err != nil {
		return Content{}, noContentError(err)
	}
	return Content{Type: ContentTypeImage, Image: data, ImageFormat: "png", fromBitmap: true}, nil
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

func decodeDIB(dib []byte) (*image.NRGBA, error) {
	if len(dib) < dibInfoHeaderSize {
		return nil, errors.New("bitmap: header truncated")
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
		return nil, fmt.Errorf("bitmap: unsupported header size %d", headerSize)
	}
	if width <= 0 || height <= 0 || width > maxDIBPixels/height {
		return nil, fmt.Errorf("bitmap: unsupported size %dx%d", width, height)
	}
	switch bpp {
	case 1, 4, 8, 16, 24, 32:
	default:
		return nil, fmt.Errorf("bitmap: unsupported bit depth %d", bpp)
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
			return nil, fmt.Errorf("bitmap: color masks with bit depth %d", bpp)
		}
		// The masks are at byte 40: part of a longer header, or right after
		// a 40-byte one.
		if len(dib) < dibInfoHeaderSize+12 {
			return nil, errors.New("bitmap: color masks truncated")
		}
		red, green, blue = le.Uint32(dib[40:]), le.Uint32(dib[44:]), le.Uint32(dib[48:])
		if headerSize == dibInfoHeaderSize {
			offset += 12
		}
		if headerSize >= 56 {
			alpha = le.Uint32(dib[52:])
		}
	default:
		return nil, fmt.Errorf("bitmap: unsupported compression %d", compression)
	}

	var palette []byte
	if bpp <= 8 {
		if colorsUsed == 0 || colorsUsed > 1<<bpp {
			colorsUsed = 1 << bpp
		}
	}
	tableEnd := offset + colorsUsed*4
	if tableEnd > uint64(len(dib)) {
		return nil, errors.New("bitmap: color table truncated")
	}
	if bpp <= 8 {
		palette = dib[offset:tableEnd]
	}

	stride := (width*bpp + 31) / 32 * 4
	if uint64(stride)*uint64(height) > uint64(len(dib))-tableEnd {
		return nil, errors.New("bitmap: pixel data truncated")
	}
	pixels := dib[tableEnd:]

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
