//go:build windows

package desktop

import (
	"encoding/binary"
	"fmt"
	"log/slog"
	"math"
	"runtime"
	"syscall"
	"unsafe"
)

// WASAPI COM GUIDs
var (
	clsidMMDeviceEnumerator = comGUID{0xBCDE0395, 0xE52F, 0x467C, [8]byte{0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}}
	iidIMMDeviceEnumerator  = comGUID{0xA95664D2, 0x9614, 0x4F35, [8]byte{0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}}
	iidIAudioClient         = comGUID{0x1CB9AD4C, 0xDBFA, 0x4c32, [8]byte{0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}}
	iidIAudioCaptureClient  = comGUID{0xC8ADBD64, 0xE71E, 0x48a0, [8]byte{0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}}
)

// WASAPI constants
const (
	eRender                = 0
	eConsole               = 0
	audclntStreamLoopback  = 0x00020000
	audclntShareModeShared = 0
	waveFormatIEEEFloat    = 0x0003
	waveFormatExtensible   = 0xFFFE

	// COM vtable indices (IUnknown = 0,1,2; interface methods start at 3)
	mmdeGetDefaultAudioEndpoint = 4  // IMMDeviceEnumerator::GetDefaultAudioEndpoint
	mmDeviceActivate            = 3  // IMMDevice::Activate
	audioClientInitialize       = 3  // IAudioClient::Initialize
	audioClientGetBufferSize    = 4  // IAudioClient::GetBufferSize
	audioClientGetMixFormat     = 8  // IAudioClient::GetMixFormat (after GetStreamLatency=5, GetCurrentPadding=6, IsFormatSupported=7)
	audioClientStart            = 10 // IAudioClient::Start (after GetDevicePeriod=9)
	audioClientStop             = 11 // IAudioClient::Stop
	audioClientGetService       = 14 // IAudioClient::GetService (after Reset=12, SetEventHandle=13)
	capClientGetBuffer          = 3  // IAudioCaptureClient::GetBuffer
	capClientReleaseBuffer      = 4  // IAudioCaptureClient::ReleaseBuffer
)

// WAVEFORMATEX layout
type waveFormatEx struct {
	FormatTag      uint16
	Channels       uint16
	SamplesPerSec  uint32
	AvgBytesPerSec uint32
	BlockAlign     uint16
	BitsPerSample  uint16
	CbSize         uint16
}

// wasapiDevice is the default playback device, read back through WASAPI
// loopback. Used by one threadCapturer, on its thread only.
type wasapiDevice struct {
	enumerator    uintptr
	device        uintptr
	audioClient   uintptr
	captureClient uintptr
	format        waveFormatEx
}

// NewAudioCapturer creates a WASAPI loopback audio capturer.
func NewAudioCapturer() AudioCapturer { return newThreadCapturer(&wasapiDevice{}) }

// audioCaptureSupported reports whether NewAudioCapturer can capture here.
func audioCaptureSupported() bool { return true }

func (w *wasapiDevice) lockThread()   { runtime.LockOSThread() }
func (w *wasapiDevice) unlockThread() { runtime.UnlockOSThread() }

func (w *wasapiDevice) initCOM() uint32 {
	hr, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	return uint32(hr)
}

func (w *wasapiDevice) uninitCOM() { procCoUninitialize.Call() }

func (w *wasapiDevice) open() (int, error) {
	const clsctxAll = 0x1 | 0x2 | 0x4 | 0x10
	hr, _, _ := syscall.SyscallN(
		procCoCreateInstance.Addr(),
		uintptr(unsafe.Pointer(&clsidMMDeviceEnumerator)),
		0, // pUnkOuter
		clsctxAll,
		uintptr(unsafe.Pointer(&iidIMMDeviceEnumerator)),
		uintptr(unsafe.Pointer(&w.enumerator)),
	)
	if int32(hr) < 0 {
		return 0, fmt.Errorf("CoCreateInstance MMDeviceEnumerator: 0x%08X", uint32(hr))
	}
	if _, err := comCall(w.enumerator, mmdeGetDefaultAudioEndpoint,
		eRender, eConsole, uintptr(unsafe.Pointer(&w.device))); err != nil {
		return 0, fmt.Errorf("GetDefaultAudioEndpoint: %w", err)
	}
	if _, err := comCall(w.device, mmDeviceActivate,
		uintptr(unsafe.Pointer(&iidIAudioClient)),
		clsctxAll,
		0,
		uintptr(unsafe.Pointer(&w.audioClient)),
	); err != nil {
		return 0, fmt.Errorf("Activate IAudioClient: %w", err)
	}
	if err := w.initialize(); err != nil {
		return 0, err
	}
	if _, err := comCall(w.audioClient, audioClientGetService,
		uintptr(unsafe.Pointer(&iidIAudioCaptureClient)),
		uintptr(unsafe.Pointer(&w.captureClient)),
	); err != nil {
		return 0, fmt.Errorf("GetService IAudioCaptureClient: %w", err)
	}
	if _, err := comCall(w.audioClient, audioClientStart); err != nil {
		return 0, fmt.Errorf("Start: %w", err)
	}
	return int(w.format.SamplesPerSec), nil
}

// initialize sets the audio client up for loopback, in the device's own format.
func (w *wasapiDevice) initialize() error {
	var mixFormat uintptr
	if _, err := comCall(w.audioClient, audioClientGetMixFormat, uintptr(unsafe.Pointer(&mixFormat))); err != nil {
		return fmt.Errorf("GetMixFormat: %w", err)
	}
	// Initialize reads it, too.
	defer procCoTaskMemFree.Call(mixFormat)
	w.format = *(*waveFormatEx)(unsafe.Pointer(mixFormat))
	slog.Info("WASAPI mix format",
		"channels", w.format.Channels,
		"sampleRate", w.format.SamplesPerSec,
		"bitsPerSample", w.format.BitsPerSample,
		"formatTag", w.format.FormatTag,
	)
	const buffer = 200 * 10000 // 200 ms, in units of 100 ns
	if _, err := comCall(w.audioClient, audioClientInitialize,
		audclntShareModeShared,
		audclntStreamLoopback,
		buffer,
		0, // periodicity
		mixFormat,
		0, // AudioSessionGuid
	); err != nil {
		return fmt.Errorf("Initialize: %w", err)
	}
	return nil
}

func (w *wasapiDevice) read(enc *pcmuEncoder) (int, *captureError) {
	var data uintptr
	var frames, flags uint32
	hr, _, _ := syscall.SyscallN(
		comVtblFn(w.captureClient, capClientGetBuffer),
		w.captureClient,
		uintptr(unsafe.Pointer(&data)),
		uintptr(unsafe.Pointer(&frames)),
		uintptr(unsafe.Pointer(&flags)),
		0, // devicePosition
		0, // qpcPosition
	)
	if int32(hr) < 0 {
		return 0, &captureError{call: "GetBuffer", hr: uint32(hr)}
	}
	if frames == 0 {
		return 0, nil
	}
	if silent := flags&0x2 != 0; silent || data == 0 { // AUDCLNT_BUFFERFLAGS_SILENT
		enc.writeSilence(int(frames))
	} else {
		w.mixDown(data, int(frames), enc)
	}
	hr, _, _ = syscall.SyscallN(
		comVtblFn(w.captureClient, capClientReleaseBuffer),
		w.captureClient,
		uintptr(frames),
	)
	if int32(hr) < 0 {
		return 0, &captureError{call: "ReleaseBuffer", hr: uint32(hr), final: true}
	}
	return int(frames), nil
}

// mixDown writes the average of all channels.
func (w *wasapiDevice) mixDown(data uintptr, frames int, enc *pcmuEncoder) {
	channels := int(w.format.Channels)
	bytesPerSample := int(w.format.BitsPerSample) / 8
	bytesPerFrame := channels * bytesPerSample
	isFloat := w.format.FormatTag == waveFormatIEEEFloat ||
		(w.format.FormatTag == waveFormatExtensible && w.format.BitsPerSample == 32)
	raw := unsafe.Slice((*byte)(unsafe.Pointer(data)), frames*bytesPerFrame)
	for i := range frames {
		var mono float64
		for ch := range channels {
			offset := i*bytesPerFrame + ch*bytesPerSample
			if isFloat && bytesPerSample == 4 {
				mono += float64(math.Float32frombits(binary.LittleEndian.Uint32(raw[offset:])))
			} else if bytesPerSample == 2 {
				mono += float64(int16(binary.LittleEndian.Uint16(raw[offset:]))) / 32768.0
			}
		}
		enc.write(mono / float64(channels))
	}
}

func (w *wasapiDevice) close() {
	if w.audioClient != 0 {
		_, _ = comCall(w.audioClient, audioClientStop)
	}
	for _, obj := range []*uintptr{&w.captureClient, &w.audioClient, &w.device, &w.enumerator} {
		comRelease(*obj) // 0 is none
		*obj = 0
	}
}

var procCoCreateInstance = ole32DLL.NewProc("CoCreateInstance")
