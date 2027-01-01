//go:build windows

package clipboard

import (
	"errors"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                       = syscall.NewLazyDLL("user32.dll")
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	procOpenClipboard            = user32.NewProc("OpenClipboard")
	procCloseClipboard           = user32.NewProc("CloseClipboard")
	procEmptyClipboard           = user32.NewProc("EmptyClipboard")
	procIsClipboardFormatAvail   = user32.NewProc("IsClipboardFormatAvailable")
	procGetClipboardData         = user32.NewProc("GetClipboardData")
	procSetClipboardData         = user32.NewProc("SetClipboardData")
	procRegisterClipboardFormatW = user32.NewProc("RegisterClipboardFormatW")
	procGetClipboardSequenceNum  = user32.NewProc("GetClipboardSequenceNumber")
	procGlobalAlloc              = kernel32.NewProc("GlobalAlloc")
	procGlobalLock               = kernel32.NewProc("GlobalLock")
	procGlobalUnlock             = kernel32.NewProc("GlobalUnlock")
	procGlobalSize               = kernel32.NewProc("GlobalSize")
)

const (
	cfDIB         = 8
	cfUnicodeText = 13
	gmemMoveable  = 0x0002
)

type SystemClipboard struct{}

var (
	formatInit sync.Once
	formatRTF  uint32
	formatPNG  uint32
	formatJPEG uint32
)

func NewSystemClipboard() *SystemClipboard {
	return &SystemClipboard{}
}

var _ ChangeCounter = (*SystemClipboard)(nil)

// ChangeCount is the window station's clipboard sequence number. Windows
// bumps it on every change, a copy of identical content included, and reading
// it does not open the clipboard. It is 0 when this process may not access
// the clipboard; the watcher then compares content hashes instead.
func (s *SystemClipboard) ChangeCount() (uint64, bool) {
	r, _, _ := procGetClipboardSequenceNum.Call()
	if r == 0 {
		return 0, false
	}
	return uint64(uint32(r)), true
}

func openClipboard() error {
	r, _, err := procOpenClipboard.Call(0)
	if r == 0 {
		return err
	}
	return nil
}

func closeClipboard() {
	procCloseClipboard.Call()
}

func emptyClipboard() error {
	r, _, err := procEmptyClipboard.Call()
	if r == 0 {
		return err
	}
	return nil
}

func isClipboardFormatAvailable(format uint32) bool {
	r, _, _ := procIsClipboardFormatAvail.Call(uintptr(format))
	return r != 0
}

func getClipboardData(format uint32) (windows.Handle, error) {
	r, _, err := procGetClipboardData.Call(uintptr(format))
	if r == 0 {
		return 0, err
	}
	return windows.Handle(r), nil
}

func setClipboardData(format uint32, handle windows.Handle) error {
	r, _, err := procSetClipboardData.Call(uintptr(format), uintptr(handle))
	if r == 0 {
		return err
	}
	return nil
}

func registerClipboardFormat(name string) uint32 {
	ptr, _ := windows.UTF16PtrFromString(name)
	r, _, _ := procRegisterClipboardFormatW.Call(uintptr(unsafe.Pointer(ptr)))
	return uint32(r)
}

func globalAlloc(flags uint32, size uintptr) (windows.Handle, error) {
	r, _, err := procGlobalAlloc.Call(uintptr(flags), size)
	if r == 0 {
		return 0, err
	}
	return windows.Handle(r), nil
}

func globalLock(handle windows.Handle) (unsafe.Pointer, error) {
	r, _, err := procGlobalLock.Call(uintptr(handle))
	if r == 0 {
		return nil, err
	}
	return unsafe.Pointer(r), nil
}

func globalUnlock(handle windows.Handle) {
	procGlobalUnlock.Call(uintptr(handle))
}

func globalSize(handle windows.Handle) uintptr {
	r, _, _ := procGlobalSize.Call(uintptr(handle))
	return r
}

func (s *SystemClipboard) GetContent() (Content, error) {
	content, dib, failure, err := s.readClipboard()
	if dib == nil {
		return content, err
	}
	// Converted after the clipboard is closed: encoding a large screenshot
	// must not keep other programs from using it.
	return contentFromDIB(dib, failure)
}

// readClipboard returns the content, or the raw CF_DIB bytes when a plain
// bitmap is all there is to send.
// failure is returned with the bitmap: a better format that could not be read.
func (s *SystemClipboard) readClipboard() (content Content, dib []byte, failure, err error) {
	// The clipboard belongs to the thread that opened it.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	formatInit.Do(initFormats)
	if err := openClipboard(); err != nil {
		return Content{}, nil, nil, err
	}
	defer closeClipboard()

	// failure is a format that was present but could not be read (e.g. an
	// app that renders on demand is hung): the clipboard is then unknown, not
	// empty.
	if formatPNG != 0 && isClipboardFormatAvailable(formatPNG) {
		data, err := readClipboardBytes(formatPNG)
		if err == nil {
			return Content{Type: ContentTypeImage, Image: data, ImageFormat: "png"}, nil, nil, nil
		}
		failure = err
	}

	if formatJPEG != 0 && isClipboardFormatAvailable(formatJPEG) {
		data, err := readClipboardBytes(formatJPEG)
		if err == nil {
			return Content{Type: ContentTypeImage, Image: data, ImageFormat: "jpeg"}, nil, nil, nil
		}
		if failure == nil {
			failure = err
		}
	}

	if formatRTF != 0 && isClipboardFormatAvailable(formatRTF) {
		data, err := readClipboardBytes(formatRTF)
		if err == nil {
			return Content{Type: ContentTypeRTF, RTF: data}, nil, nil, nil
		}
		if failure == nil {
			failure = err
		}
	}

	if isClipboardFormatAvailable(cfUnicodeText) {
		text, err := readClipboardText()
		if err != nil {
			return Content{}, nil, nil, err
		}
		return Content{Type: ContentTypeText, Text: text}, nil, nil, nil
	}

	// Some programs offer an image only as a plain bitmap (#15142). Windows
	// provides CF_DIB for CF_BITMAP and CF_DIBV5 too. It comes after RTF and
	// text because office programs also put a picture of copied cells or
	// text there.
	if isClipboardFormatAvailable(cfDIB) {
		data, usable, err := readClipboardDIB()
		if usable {
			return Content{}, data, failure, nil
		}
		if failure == nil {
			failure = err
		}
	}

	// No format the agent can carry. This is reported as unsupported content,
	// never as an empty clipboard: the watcher runs in the SYSTEM helper, and
	// there a file copy (Explorer, SetFileDropList) shows no formats at all, so
	// CountClipboardFormats cannot tell it from a cleared clipboard (#11325
	// lab, row 6). Taking a file copy for "empty" let the viewer paste its own
	// clipboard over the file; a genuine clear held as unsupported only costs
	// one paste that keeps the remote's (empty) clipboard, and the next local
	// copy wins again.
	return Content{}, nil, nil, noContentError(failure)
}

func (s *SystemClipboard) SetContent(content Content) error {
	formatInit.Do(initFormats)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := openClipboard(); err != nil {
		return err
	}
	defer closeClipboard()

	if err := emptyClipboard(); err != nil {
		return err
	}

	switch content.Type {
	case ContentTypeText:
		return writeClipboardText(content.Text)
	case ContentTypeRTF:
		if formatRTF == 0 {
			return errors.New("clipboard: RTF format unavailable")
		}
		return writeClipboardBytes(formatRTF, content.RTF)
	case ContentTypeImage:
		if content.ImageFormat == "png" && formatPNG != 0 {
			return writeClipboardBytes(formatPNG, content.Image)
		}
		if content.ImageFormat == "jpeg" && formatJPEG != 0 {
			return writeClipboardBytes(formatJPEG, content.Image)
		}
		return errors.New("clipboard: unsupported image format")
	default:
		return errors.New("clipboard: unsupported content type")
	}
}

func initFormats() {
	formatRTF = registerClipboardFormat("Rich Text Format")
	formatPNG = registerClipboardFormat("PNG")
	formatJPEG = registerClipboardFormat("JFIF")
}

func readClipboardText() (string, error) {
	handle, err := getClipboardData(cfUnicodeText)
	if err != nil {
		return "", err
	}
	ptr, err := globalLock(handle)
	if err != nil {
		return "", err
	}
	defer globalUnlock(handle)

	return windows.UTF16PtrToString((*uint16)(ptr)), nil
}

// readClipboardDIB copies the bitmap if it can be converted. An error means it
// could not be read; unusable without one means it is not a bitmap to send.
func readClipboardDIB() (data []byte, usable bool, err error) {
	handle, err := getClipboardData(cfDIB)
	if err != nil {
		return nil, false, err
	}
	ptr, err := globalLock(handle)
	if err != nil {
		return nil, false, err
	}
	defer globalUnlock(handle)

	size := globalSize(handle)
	if size == 0 {
		return nil, false, errors.New("clipboard: empty data")
	}

	data, usable = copyDIB(unsafe.Slice((*byte)(ptr), int(size)))
	return data, usable, nil
}

func readClipboardBytes(format uint32) ([]byte, error) {
	handle, err := getClipboardData(format)
	if err != nil {
		return nil, err
	}
	ptr, err := globalLock(handle)
	if err != nil {
		return nil, err
	}
	defer globalUnlock(handle)

	size := globalSize(handle)
	if size == 0 {
		return nil, errors.New("clipboard: empty data")
	}

	data := unsafe.Slice((*byte)(ptr), int(size))
	copyBytes := make([]byte, len(data))
	copy(copyBytes, data)
	return copyBytes, nil
}

func writeClipboardText(text string) error {
	utf16Text, err := windows.UTF16FromString(text)
	if err != nil {
		return err
	}
	length := len(utf16Text) * 2
	handle, err := globalAlloc(gmemMoveable, uintptr(length))
	if err != nil {
		return err
	}
	ptr, err := globalLock(handle)
	if err != nil {
		return err
	}
	defer globalUnlock(handle)

	data := unsafe.Slice((*byte)(ptr), length)
	for i, v := range utf16Text {
		data[i*2] = byte(v)
		data[i*2+1] = byte(v >> 8)
	}

	return setClipboardData(cfUnicodeText, handle)
}

func writeClipboardBytes(format uint32, data []byte) error {
	if len(data) == 0 {
		return errors.New("clipboard: empty data")
	}
	handle, err := globalAlloc(gmemMoveable, uintptr(len(data)))
	if err != nil {
		return err
	}
	ptr, err := globalLock(handle)
	if err != nil {
		return err
	}
	defer globalUnlock(handle)

	buf := unsafe.Slice((*byte)(ptr), len(data))
	copy(buf, data)

	return setClipboardData(format, handle)
}
