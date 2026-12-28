//go:build windows && !cgo

package desktop

import (
	"errors"
	"fmt"
	"image"
	"log/slog"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// DXGI/D3D11 DLL procs
var (
	d3d11DLL = syscall.NewLazyDLL("d3d11.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procD3D11CreateDevice = d3d11DLL.NewProc("D3D11CreateDevice")

	// Desktop switching — needed to follow UAC/lock screen secure desktop.
	procOpenInputDesktop          = user32.NewProc("OpenInputDesktop")
	procSetThreadDesktop          = user32.NewProc("SetThreadDesktop")
	procGetThreadDesktop          = user32.NewProc("GetThreadDesktop")
	procCloseDesktop              = user32.NewProc("CloseDesktop")
	procGetCurrentThreadId        = kernel32.NewProc("GetCurrentThreadId")
	procGetUserObjectInformationW = user32.NewProc("GetUserObjectInformationW")
)

// D3D11/DXGI constants
const (
	d3dDriverTypeHardware = 1
	d3dFeatureLevel11_0   = 0xb000
	d3d11SDKVersion       = 7

	// D3D11CreateDevice flags
	d3d11CreateDeviceBGRASupport  = 0x20
	d3d11CreateDeviceVideoSupport = 0x800

	d3d11UsageStaging  = 3
	d3d11CPUAccessRead = 0x20000
	dxgiFormatB8G8R8A8 = 87

	dxgiErrWaitTimeout   = 0x887A0027
	dxgiErrAccessLost    = 0x887A0026
	dxgiErrInvalidCall   = 0x887A0001
	dxgiErrDeviceRemoved = 0x887A0005
	dxgiErrDeviceReset   = 0x887A0007

	// Desktop access rights for OpenInputDesktop (GENERIC_ALL).
	// Required to attach to the secure desktop (UAC, lock screen).
	desktopGenericAll = 0x10000000

	// GetUserObjectInformation index for desktop name (UOI_NAME).
	uoiName = 2

	// DXGI/D3D11 COM vtable indices
	vtblRelease                = 2   // IUnknown
	dxgiDeviceGetAdapter       = 7   // IDXGIDevice (after IUnknown+IDXGIObject)
	dxgiAdapterEnumOutputs     = 7   // IDXGIAdapter
	dxgiOutput1DuplicateOutput = 22  // IDXGIOutput1
	dxgiDuplGetDesc            = 7   // IDXGIOutputDuplication
	dxgiDuplAcquireNextFrame   = 8   // IDXGIOutputDuplication
	dxgiDuplGetFrameDirtyRects = 9   // IDXGIOutputDuplication::GetFrameDirtyRects
	dxgiDuplGetFrameMoveRects  = 10  // IDXGIOutputDuplication::GetFrameMoveRects
	dxgiDuplReleaseFrame       = 14  // IDXGIOutputDuplication
	d3d11DeviceCreateTexture2D = 5   // ID3D11Device
	d3d11CtxMap                = 14  // ID3D11DeviceContext
	d3d11CtxUnmap              = 15  // ID3D11DeviceContext
	d3d11CtxCopyResource       = 47  // ID3D11DeviceContext
	d3d11CtxFlush              = 111 // ID3D11DeviceContext::Flush (void, no params beyond this)
)

// COM GUIDs for DXGI interfaces
var (
	iidIDXGIDevice     = comGUID{0x54ec77fa, 0x1377, 0x44e6, [8]byte{0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}}
	iidID3D11Texture2D = comGUID{0x6f15aaf2, 0xd208, 0x4e89, [8]byte{0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}}
	iidIDXGIOutput1    = comGUID{0x00cddea8, 0x939b, 0x4b83, [8]byte{0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}}
)

// d3d11Texture2DDesc matches D3D11_TEXTURE2D_DESC (44 bytes).
type d3d11Texture2DDesc struct {
	Width          uint32
	Height         uint32
	MipLevels      uint32
	ArraySize      uint32
	Format         uint32
	SampleCount    uint32 // DXGI_SAMPLE_DESC.Count
	SampleQuality  uint32 // DXGI_SAMPLE_DESC.Quality
	Usage          uint32
	BindFlags      uint32
	CPUAccessFlags uint32
	MiscFlags      uint32
}

// d3d11MappedSubresource matches D3D11_MAPPED_SUBRESOURCE.
type d3d11MappedSubresource struct {
	PData      uintptr
	RowPitch   uint32
	DepthPitch uint32
}

type dxgiRational struct {
	Numerator   uint32
	Denominator uint32
}

// dxgiModeDesc matches DXGI_MODE_DESC.
type dxgiModeDesc struct {
	Width            uint32
	Height           uint32
	RefreshRate      dxgiRational
	Format           uint32
	ScanlineOrdering uint32
	Scaling          uint32
}

// dxgiOutDuplDesc matches DXGI_OUTDUPL_DESC.
type dxgiOutDuplDesc struct {
	ModeDesc                   dxgiModeDesc
	Rotation                   uint32
	DesktopImageInSystemMemory int32 // BOOL
}

// dxgiRECT matches the Win32 RECT structure used by GetFrameDirtyRects.
type dxgiRECT struct {
	Left, Top, Right, Bottom int32
}

// dxgiOutDuplFrameInfo matches DXGI_OUTDUPL_FRAME_INFO.
type dxgiOutDuplFrameInfo struct {
	LastPresentTime           int64
	LastMouseUpdateTime       int64
	AccumulatedFrames         uint32
	RectsCoalesced            int32
	ProtectedContentMaskedOut int32
	PointerPositionX          int32
	PointerPositionY          int32
	PointerVisible            int32
	TotalMetadataBufferSize   uint32
	PointerShapeBufferSize    uint32
}

// dxgiCapturer implements ScreenCapturer using DXGI Desktop Duplication (pure Go, no CGO).
// Falls back to GDI on init failure.
type dxgiCapturer struct {
	config CaptureConfig
	mu     sync.Mutex

	// captureThreadPinned indicates the capture goroutine has been pinned to a
	// single OS thread. SetThreadDesktop is per-thread and must remain stable
	// across desktop transitions.
	captureThreadPinned bool

	// D3D11/DXGI COM objects
	device      uintptr // ID3D11Device
	context     uintptr // ID3D11DeviceContext
	duplication uintptr // IDXGIOutputDuplication
	staging     uintptr // ID3D11Texture2D (staging, CPU-readable)
	gpuTexture  uintptr // ID3D11Texture2D (DEFAULT usage, RENDER_TARGET bind, for GPU pipeline)

	width     int // logical desktop dimensions (post-rotation, what the user sees)
	height    int
	texWidth  int // native texture dimensions (pre-rotation, what DXGI returns)
	texHeight int
	rotation  uint32 // DXGI_MODE_ROTATION (0=unspecified, 1=identity, 2=90, 3=180, 4=270)
	inited    bool
	// closed is set by Close and never cleared: a capturer that is called
	// again after its session ended (a screenshot that borrowed it) must not
	// create a duplication nothing would release (#12624). Guarded by mu.
	closed bool

	// What the last initDXGI said about DuplicateOutput, and the pacing of
	// attempts to leave the GDI fallback. Guarded by mu.
	lastDuplication duplicationErrorClass
	dxgiRetry       dxgiRetry
	// outputMonitor is the HMONITOR of the selected output, from
	// IDXGIOutput::GetDesc (0 if unknown), stored even when DuplicateOutput
	// then fails. outputRect is the duplicated output's desktop rectangle in
	// virtual-screen coordinates. The one-shot GDI fallback
	// blits exactly this rectangle, and only while the monitor still has it.
	outputMonitor uintptr
	outputRect    image.Rectangle

	// True when CaptureTexture has an in-flight AcquireNextFrame that hasn't been released yet.
	textureFrameAcquired bool

	// Desktop handle opened via OpenInputDesktop: the one the constructor
	// attached to for initDXGI (#14648), or the one a later desktop switch
	// attached the capture thread to. Closed on next switch or release; the
	// close is refused while a thread is still on it. Zero means the capturer
	// no longer tracks a handle.
	currentDesktop uintptr
	// desktopCalls closes currentDesktop in closeDesktopHandle; nil means the
	// real Win32 calls. Tests set a fake (dxgi_desktop_handle_windows_test.go).
	desktopCalls desktopCalls

	// Last AcquireNextFrame accumulated count
	lastAccumulatedFrames uint32

	// Failure tracking for GDI fallback
	consecutiveFailures int
	// gdiFallback is assigned only through setGDIFallbackLocked, which also
	// publishes it to gdiFallbackView.
	gdiFallback *gdiCapturer
	// gdiFallbackView is gdiFallback for CaptureWarning, which must not wait
	// on c.mu: Capture holds c.mu for the whole GDI capture, so a wedged
	// BitBlt or SetThreadDesktop would otherwise silence the metrics line.
	gdiFallbackView atomic.Pointer[gdiCapturer]
	// gdiFollowsDesktop is the input desktop name this capturer's thread
	// could NOT attach to, while the GDI fallback's own thread did. Set only
	// in checkDesktopSwitch's SetThreadDesktop-failure branch; it stops the
	// next tick re-detecting the same mismatch as a new desktop change.
	gdiFollowsDesktop string
	gdiFollowsSince   time.Time // when that attach failed; see gdiAlreadyFollowsInputDesktop
	gdiNoFrameCount   int
	lastGDIRepair     time.Time
	lastRegionLog     time.Time // rate limit for newGDIFallbackLocked's warning

	// origin is the current source's; see notePictureOriginLocked.
	origin pictureOrigin
	// dxgiInit is initDXGI and listMonitors is ListMonitors; nil means the
	// real one. Tests set fakes (gdi_fallback_windows_test.go).
	dxgiInit     func(*dxgiCapturer) error
	listMonitors func() ([]MonitorInfo, error)

	// Diagnostic counters for debugging capture failures
	diagTimeouts      int
	diagZeroFrames    int
	diagSuccessFrames int
	diagLogInterval   int // log every N skips

	// Periodic desktop check: detect UAC/lock screen transitions that
	// don't trigger DXGI_ERROR_ACCESS_LOST (Secure Desktop activation
	// may just cause timeouts instead).
	lastDesktopCheck time.Time

	// Rate limit the "desktop check skipped" diagnostic so logs don't
	// explode when the skip condition persists across many 500ms ticks.
	lastDesktopSkipLog time.Time

	// Desktop switch notification for the session layer.
	desktopSwitchFlag atomic.Bool // set on switch, cleared by ConsumeDesktopSwitch
	secureDesktopFlag atomic.Bool // true when on Winlogon/Screen-saver
	// startedOnFallback: the constructor did not start DXGI and no desktop
	// check has run since (desktopCheckSignals).
	startedOnFallback bool

	// Cross-thread cursor state: updated by the capture thread (which has the
	// correct desktop via SetThreadDesktop), read by the cursor stream goroutine
	// whose GetCursorInfo would fail on a different-desktop thread.
	cursorX     atomic.Int32
	cursorY     atomic.Int32
	cursorVis   atomic.Bool
	cursorShape atomic.Value // string: CSS cursor name (e.g. "default", "pointer", "text")
}

// newPlatformCapturer tries DXGI Desktop Duplication first, falls back to GDI.
// While a secure desktop is shown it starts on GDI.
func newPlatformCapturer(config CaptureConfig) (ScreenCapturer, error) {
	return newDXGICapturer(config, win32DesktopCalls{where: "newPlatformCapturer"}, (*dxgiCapturer).initDXGI), nil
}

// newDXGICapturer is newPlatformCapturer with the desktop calls and initDXGI
// passed in, so a test can run the constructor and Close without a display.
func newDXGICapturer(config CaptureConfig, calls desktopCalls, initDXGI func(*dxgiCapturer) error) *dxgiCapturer {
	// When running as a helper process spawned into a user session (e.g.,
	// SYSTEM in Session 1), the thread is not automatically attached to the
	// input desktop. DuplicateOutput requires the calling thread to be on the
	// correct desktop, so initDXGI runs on one locked OS thread attached to
	// the input desktop (runInitOnInputDesktop).
	//
	// The attach lasts only as long as initDXGI (#14648): afterwards the
	// thread goes back to the desktop it was on and the capturer takes the
	// handle as currentDesktop, which Close releases. Left attached, the
	// handle could not be closed, and every standalone capture (one capturer
	// each) left one Desktop handle open.
	c := &dxgiCapturer{config: config, desktopCalls: calls, dxgiInit: initDXGI}
	var initErr error
	res := runInitOnInputDesktop(calls, func() {
		if onSecureDesktop() {
			// DXGI may start here, but the capture leaves it at the first desktop
			// check. Until then clicks would go to the selected display, and a
			// secure desktop is shown and captured from the origin.
			initErr = errSecureDesktopShown
			return
		}
		initErr = c.startDXGILocked()
	})
	c.currentDesktop = res.owned
	if res.attachErr != nil {
		slog.Debug("DXGI capturer init: could not attach to the input desktop", "error", res.attachErr.Error())
	} else {
		slog.Info("Attached thread to input desktop", "desktop", fmt.Sprintf("0x%X", res.owned))
	}
	if res.detachErr != nil {
		slog.Warn("Capture thread could not leave the input desktop after init; its desktop handle stays open",
			"desktop", fmt.Sprintf("0x%X", res.owned), "error", res.detachErr.Error())
	}

	if initErr != nil {
		if errors.Is(initErr, errSecureDesktopShown) {
			slog.Info("Secure desktop shown at the start of capture, using GDI capture")
		} else {
			slog.Warn("DXGI Desktop Duplication unavailable, using internal GDI fallback", "error", initErr.Error())
		}
		// Return the dxgiCapturer with GDI fallback instead of a standalone
		// gdiCapturer. The dxgiCapturer's checkDesktopSwitch() will detect
		// desktop transitions (e.g. login after lock screen) and reinit DXGI
		// when the desktop becomes available. A standalone gdiCapturer has no
		// desktop switch detection and would be stuck forever.
		// The flag first: it decides where the fallback starts. On the ordinary
		// desktop that is the selected display, on any other, or when the
		// desktop cannot be read, the origin. Windows also refuses DXGI for a
		// display that another capturer still duplicates, as after a choice of
		// the display that is already shown.
		c.secureDesktopFlag.Store(!onOrdinaryDesktop())
		c.startedOnFallback = true
		c.setGDIFallbackLocked(c.newGDIFallbackLocked())
		return c
	}
	slog.Info("DXGI Desktop Duplication initialized",
		"display", config.DisplayIndex, "width", c.width, "height", c.height)
	return c
}

// startDXGILocked is initDXGI, and records where the output starts. Caller holds
// c.mu (or is the constructor).
func (c *dxgiCapturer) startDXGILocked() error {
	init := c.dxgiInit
	if init == nil {
		init = (*dxgiCapturer).initDXGI
	}
	if err := init(c); err != nil {
		return err
	}
	if !c.outputRect.Empty() {
		c.notePictureOriginLocked(c.outputRect.Min)
	}
	return nil
}

// initDXGI creates the device, the duplication and the textures. On failure
// nothing is held. Caller holds c.mu (or is the constructor).
func (c *dxgiCapturer) initDXGI() error {
	c.lastDuplication = duplicationOK
	if c.closed {
		return fmt.Errorf("DXGI capturer is closed")
	}
	// Overwriting a live duplication would leak it, and DuplicateOutput would
	// then fail against this capturer's own leftover.
	c.releaseDXGI()

	// D3D11CreateDevice
	var device, context uintptr
	featureLevel := uint32(d3dFeatureLevel11_0)
	var actualLevel uint32

	flags := uintptr(d3d11CreateDeviceBGRASupport | d3d11CreateDeviceVideoSupport)
	hr, _, _ := procD3D11CreateDevice.Call(
		0,                                      // pAdapter (NULL = default)
		uintptr(d3dDriverTypeHardware),         // DriverType
		0,                                      // Software
		flags,                                  // Flags
		uintptr(unsafe.Pointer(&featureLevel)), // pFeatureLevels
		1,                                      // FeatureLevels count
		uintptr(d3d11SDKVersion),               // SDKVersion
		uintptr(unsafe.Pointer(&device)),       // ppDevice
		uintptr(unsafe.Pointer(&actualLevel)),  // pFeatureLevel
		uintptr(unsafe.Pointer(&context)),      // ppImmediateContext
	)
	if int32(hr) < 0 && flags != 0 {
		// Some systems/drivers reject VIDEO_SUPPORT. Fall back to a plain device.
		hr, _, _ = procD3D11CreateDevice.Call(
			0,
			uintptr(d3dDriverTypeHardware),
			0,
			0,
			uintptr(unsafe.Pointer(&featureLevel)),
			1,
			uintptr(d3d11SDKVersion),
			uintptr(unsafe.Pointer(&device)),
			uintptr(unsafe.Pointer(&actualLevel)),
			uintptr(unsafe.Pointer(&context)),
		)
	}
	if int32(hr) < 0 {
		return fmt.Errorf("D3D11CreateDevice failed: 0x%08X", uint32(hr))
	}

	// QueryInterface → IDXGIDevice
	var dxgiDevice uintptr
	_, err := comCall(device, vtblQueryInterface,
		uintptr(unsafe.Pointer(&iidIDXGIDevice)),
		uintptr(unsafe.Pointer(&dxgiDevice)),
	)
	if err != nil {
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("QueryInterface IDXGIDevice: %w", err)
	}
	defer comRelease(dxgiDevice)

	// GetAdapter
	var adapter uintptr
	_, err = comCall(dxgiDevice, dxgiDeviceGetAdapter, uintptr(unsafe.Pointer(&adapter)))
	if err != nil {
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("IDXGIDevice::GetAdapter: %w", err)
	}
	defer comRelease(adapter)

	// EnumOutputs
	var output uintptr
	_, err = comCall(adapter, dxgiAdapterEnumOutputs,
		uintptr(c.config.DisplayIndex),
		uintptr(unsafe.Pointer(&output)),
	)
	if err != nil {
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("IDXGIAdapter::EnumOutputs: %w", err)
	}

	// Record which monitor this output is. Non-fatal: 0 only disables the
	// one-shot GDI fallback, which cannot then prove it reads this output.
	var outDesc dxgiOutputDesc
	var outputMonitor uintptr
	var outputRect image.Rectangle
	if hrOut, _, _ := syscall.SyscallN(comVtblFn(output, dxgiOutputGetDesc), output, uintptr(unsafe.Pointer(&outDesc))); int32(hrOut) >= 0 {
		outputMonitor = outDesc.Monitor
		outputRect = image.Rect(int(outDesc.Left), int(outDesc.Top), int(outDesc.Right), int(outDesc.Bottom))
	}
	// Stored now, not on success: the GDI fallback asks this monitor for its
	// rectangle while DuplicateOutput keeps failing.
	c.outputMonitor = outputMonitor

	// QueryInterface → IDXGIOutput1
	var output1 uintptr
	_, err = comCall(output, vtblQueryInterface,
		uintptr(unsafe.Pointer(&iidIDXGIOutput1)),
		uintptr(unsafe.Pointer(&output1)),
	)
	comRelease(output)
	if err != nil {
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("QueryInterface IDXGIOutput1: %w", err)
	}
	defer comRelease(output1)

	// DuplicateOutput
	var duplication uintptr
	dupHR, err := comCall(output1, dxgiOutput1DuplicateOutput,
		device,
		uintptr(unsafe.Pointer(&duplication)),
	)
	if err != nil {
		c.lastDuplication = classifyDuplicateOutput(uint32(dupHR))
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("IDXGIOutput1::DuplicateOutput: %w", err)
	}

	// Get output dimensions deterministically from duplication.GetDesc().
	// Avoid AcquireNextFrame probing: it can time out during init (no desktop updates yet),
	// and fallbacks like GetSystemMetrics are wrong for non-primary displays.
	var duplDesc dxgiOutDuplDesc
	hrGetDesc, _, _ := syscall.SyscallN(
		comVtblFn(duplication, dxgiDuplGetDesc),
		duplication,
		uintptr(unsafe.Pointer(&duplDesc)),
	)
	if int32(hrGetDesc) < 0 {
		comRelease(duplication)
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("IDXGIOutputDuplication::GetDesc failed: 0x%08X", uint32(hrGetDesc))
	}
	width := int(duplDesc.ModeDesc.Width)
	height := int(duplDesc.ModeDesc.Height)
	if width <= 0 || height <= 0 {
		comRelease(duplication)
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("invalid duplication dimensions: %dx%d", width, height)
	}

	// DXGI Desktop Duplication returns textures in the NATIVE (pre-rotation)
	// orientation. ModeDesc reports post-rotation (desktop) dimensions, but
	// AcquireNextFrame returns textures at native panel dimensions (swapped
	// for 90°/270°). Staging/GPU textures must match native dims so
	// CopyResource succeeds; we rotate the pixels after CPU readback.
	desktopW, desktopH := width, height // logical desktop dimensions (from ModeDesc)
	texW, texH := width, height         // native texture dimensions
	rot := duplDesc.Rotation            // 1=identity, 2=90°, 3=180°, 4=270°
	if rot == 2 || rot == 4 {           // 90° or 270° rotation
		texW, texH = height, width // native texture: ModeDesc dims swapped
	}

	// Create persistent staging texture at NATIVE dimensions
	stagingDesc := d3d11Texture2DDesc{
		Width:          uint32(texW),
		Height:         uint32(texH),
		MipLevels:      1,
		ArraySize:      1,
		Format:         dxgiFormatB8G8R8A8,
		SampleCount:    1,
		SampleQuality:  0,
		Usage:          d3d11UsageStaging,
		BindFlags:      0,
		CPUAccessFlags: d3d11CPUAccessRead,
		MiscFlags:      0,
	}
	var staging uintptr
	_, err = comCall(device, d3d11DeviceCreateTexture2D,
		uintptr(unsafe.Pointer(&stagingDesc)),
		0, // pInitialData
		uintptr(unsafe.Pointer(&staging)),
	)
	if err != nil {
		comRelease(duplication)
		comRelease(context)
		comRelease(device)
		return fmt.Errorf("CreateTexture2D staging: %w", err)
	}

	// Create GPU-only texture for zero-copy pipeline (video processor input).
	// Must have DEFAULT usage and RENDER_TARGET bind for CreateVideoProcessorInputView.
	// SHADER_RESOURCE bind is needed for AMF/NVENC to read the texture for encoding.
	// Uses native (pre-rotation) dimensions to match acquired DXGI textures.
	gpuDesc := d3d11Texture2DDesc{
		Width:          uint32(texW),
		Height:         uint32(texH),
		MipLevels:      1,
		ArraySize:      1,
		Format:         dxgiFormatB8G8R8A8,
		SampleCount:    1,
		SampleQuality:  0,
		Usage:          0, // D3D11_USAGE_DEFAULT
		BindFlags:      d3d11BindRenderTarget | d3d11BindShaderResource,
		CPUAccessFlags: 0,
		MiscFlags:      0,
	}
	var gpuTexture uintptr
	_, err = comCall(device, d3d11DeviceCreateTexture2D,
		uintptr(unsafe.Pointer(&gpuDesc)),
		0, // pInitialData
		uintptr(unsafe.Pointer(&gpuTexture)),
	)
	if err != nil {
		// Non-fatal: GPU pipeline won't work but CPU path is fine
		slog.Warn("Failed to create GPU texture for video processor pipeline", "error", err.Error())
	}

	// Round the reported desktop dimensions down to even so GetScreenBounds,
	// the CPU readback loop, and downstream encoder SetDimensions all agree.
	// See dimensions.go. The native staging/gpu textures stay at their raw
	// (texW/texH) size — the readback loop at dxgi_capture_windows.go:248
	// iterates c.height rows, which naturally truncates the odd last row.
	alignedW, alignedH := AlignEven(desktopW, desktopH)

	c.device = device
	c.context = context
	c.duplication = duplication
	captureHealth.noteDuplicated(c, c.config.DisplayIndex)
	c.staging = staging
	c.gpuTexture = gpuTexture
	c.texWidth = texW
	c.texHeight = texH
	c.width = alignedW
	c.height = alignedH
	c.rotation = rot
	c.outputRect = outputRect
	c.inited = true

	slog.Info("DXGI Desktop Duplication initialized",
		"display", c.config.DisplayIndex,
		"desktopW", desktopW, "desktopH", desktopH,
		"texW", texW, "texH", texH,
		"rotation", rot,
	)
	return nil
}

// comVtblFn resolves a COM vtable function pointer by index.
func comVtblFn(obj uintptr, idx int) uintptr {
	vtablePtr := *(*uintptr)(unsafe.Pointer(obj))
	return *(*uintptr)(unsafe.Pointer(vtablePtr + uintptr(idx)*unsafe.Sizeof(uintptr(0))))
}

// Close releases all DXGI resources.
func (c *dxgiCapturer) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.closed = true
	// Both backends, always: closing only the GDI fallback when it is set left
	// the duplication alive if the capturer held one as well.
	c.releaseDXGI()
	c.closeDesktopHandle()
	var err error
	if c.gdiFallback != nil {
		err = c.gdiFallback.Close()
		c.setGDIFallbackLocked(nil)
	}
	return err
}

// releaseDXGI releases every DXGI object this capturer holds, whether or not
// initialisation completed. Caller holds c.mu (or is the constructor).
func (c *dxgiCapturer) releaseDXGI() {
	// Best-effort: ensure we don't leave an acquired frame hanging.
	if c.textureFrameAcquired && c.duplication != 0 {
		syscall.SyscallN(comVtblFn(c.duplication, dxgiDuplReleaseFrame), c.duplication)
	}
	c.textureFrameAcquired = false
	if c.gpuTexture != 0 {
		comRelease(c.gpuTexture)
		c.gpuTexture = 0
	}
	if c.staging != 0 {
		comRelease(c.staging)
		c.staging = 0
	}
	if c.duplication != 0 {
		releaseDuplication(c.duplication)
		c.duplication = 0
		captureHealth.noteDuplicationReleased(c)
	}
	if c.context != 0 {
		comRelease(c.context)
		c.context = 0
	}
	if c.device != 0 {
		comRelease(c.device)
		c.device = 0
	}
	c.inited = false
}

// duplicationStillReferenced limits the Warn below to once per process.
var duplicationStillReferenced atomic.Bool

// releaseDuplication drops our reference. Release returns the references that
// remain: anything above zero keeps the output duplicated by this process, and
// every later DuplicateOutput on it fails with E_INVALIDARG (#12624).
func releaseDuplication(duplication uintptr) {
	refs, _, _ := syscall.SyscallN(comVtblFn(duplication, vtblRelease), duplication)
	if uint32(refs) != 0 && duplicationStillReferenced.CompareAndSwap(false, true) {
		slog.Warn("DXGI duplication is still referenced after release", "refs", uint32(refs))
	}
}

var (
	_ ScreenCapturer  = (*dxgiCapturer)(nil)
	_ BGRAProvider    = (*dxgiCapturer)(nil)
	_ TightLoopHint   = (*dxgiCapturer)(nil)
	_ FrameChangeHint = (*dxgiCapturer)(nil)
	_ TextureProvider = (*dxgiCapturer)(nil)
)
