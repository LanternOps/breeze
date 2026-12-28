package desktop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

type Codec string

const (
	CodecH264 Codec = "h264"
	CodecVP9  Codec = "vp9"
	CodecVP8  Codec = "vp8"
	CodecAV1  Codec = "av1"
)

type QualityPreset string

const (
	QualityAuto   QualityPreset = "auto"
	QualityLow    QualityPreset = "low"
	QualityMedium QualityPreset = "medium"
	QualityHigh   QualityPreset = "high"
	QualityUltra  QualityPreset = "ultra"
)

// PixelFormat describes the input pixel byte order.
type PixelFormat int

const (
	PixelFormatRGBA PixelFormat = iota
	PixelFormatBGRA
)

var (
	ErrInvalidCodec   = errors.New("invalid codec")
	ErrInvalidQuality = errors.New("invalid quality preset")
	ErrInvalidBitrate = errors.New("invalid bitrate")
	ErrInvalidFPS     = errors.New("invalid fps")

	// ErrEncoderClosed is returned by every VideoEncoder operation that needs
	// the backend once Close has run. It is the normal outcome when something
	// still in flight (a viewer message, an adaptive adjustment) meets an
	// encoder its session has just torn down or replaced, so callers that log
	// encoder errors must not report it as a failure (see logEncoderError).
	ErrEncoderClosed = errors.New("encoder closed")

	errEncoderNotInitialized = errors.New("encoder not initialized")
)

type EncoderConfig struct {
	Codec          Codec
	Quality        QualityPreset
	Bitrate        int
	FPS            int
	PreferHardware bool
	GPUVendor      string // "nvidia", "amd", "intel", or "" for auto-detect
}

func DefaultEncoderConfig() EncoderConfig {
	return EncoderConfig{
		Codec:          CodecH264,
		Quality:        QualityAuto,
		Bitrate:        2_500_000,
		FPS:            30,
		PreferHardware: false,
	}
}

type VideoEncoder struct {
	mu      sync.Mutex
	cfg     EncoderConfig
	backend encoderBackend
	// closed is set by Close and never cleared. A nil backend alone does not
	// mean closed: ReplacePlaceholderBackend fills one in.
	closed bool
	// width/height are the even-aligned dimensions of the last successful
	// SetDimensions (0x0 until one succeeds). The capture loop compares
	// captured frames against them to detect a resolution change (#11754).
	width, height int
}

// optionalKeyframeForcer is implemented by encoder backends that can force the
// next output to be an IDR/keyframe (useful for WebRTC startup and PLI/FIR).
type optionalKeyframeForcer interface {
	ForceKeyframe() error
}

// optionalStallDetector is implemented by encoder backends that can detect
// permanent stall conditions (e.g., MFT Quality VBR on certain GPUs).
type optionalStallDetector interface {
	IsPermanentlyStalled() bool
	// AdvanceStallDetection progresses the stall state machine without
	// requiring a new frame. Called from the capture loop during idle
	// periods when no Encode() calls happen but the encoder may be stalled.
	AdvanceStallDetection()
}

// optionalIdleCatchUp is implemented by encoder backends that can hold input
// frames before emitting them (#11622). The capture loop calls CatchUpIdle
// when it has no new frame; the backend re-submits its last frame only while
// the newest frame is still inside the encoder (see idleCatchUp) and returns
// the output that pushes out, or nil when there is nothing to do.
type optionalIdleCatchUp interface {
	CatchUpIdle() ([]byte, error)
}

// optionalQualityRefresh is implemented by encoder backends that may encode
// their last picture again on a static screen to refine it (qualityRefresh).
type optionalQualityRefresh interface {
	RefreshesQuality() bool
}

// optionalOldPictures is implemented by encoder backends that can give out a
// picture older than the one they are given: they keep their last frame to
// encode it again, or return each frame with a later one. DropOldPictures
// forgets all of them, and the next output is a keyframe.
type optionalOldPictures interface {
	DropOldPictures()
}

// optionalGPUOnlyMarker is implemented by hardware encoders that cannot
// accept CPU pixel data via Encode([]byte) and require EncodeTexture()
// exclusively (e.g., AMF, NVENC). When the capture path falls back to
// GDI, these encoders must be swapped to a CPU-capable software encoder
// rather than receiving Encode() calls that will always error.
type optionalGPUOnlyMarker interface {
	IsGPUOnly() bool
}

type encoderBackend interface {
	Encode(frame []byte) ([]byte, error)
	SetCodec(codec Codec) error
	SetQuality(quality QualityPreset) error
	SetBitrate(bitrate int) error
	SetFPS(fps int) error
	SetDimensions(width, height int) error
	SetPixelFormat(pf PixelFormat)
	Close() error
	Name() string
	IsHardware() bool
	IsPlaceholder() bool

	// GPU zero-copy pipeline methods
	SetD3D11Device(device, context uintptr)
	SupportsGPUInput() bool
	EncodeTexture(bgraTexture uintptr) ([]byte, error)
}

// convertTimingProvider is implemented by CPU-path backends that perform a
// pixel-format conversion (RGBA/BGRA → NV12/I420) before the actual encode
// call, so the session can report captureMs/convertMs/encodeMs separately
// (#5929). Zero-copy GPU backends do no conversion and don't implement it.
type convertTimingProvider interface {
	LastConvertDuration() time.Duration
}

// convertTimer is the shared implementation of convertTimingProvider.
// Embed it in a backend and call record() around the conversion step.
type convertTimer struct {
	lastConvertNanos atomic.Int64
}

func (c *convertTimer) record(d time.Duration) { c.lastConvertNanos.Store(d.Nanoseconds()) }

// LastConvertDuration returns the duration of the most recent conversion.
func (c *convertTimer) LastConvertDuration() time.Duration {
	return time.Duration(c.lastConvertNanos.Load())
}

type backendFactory func(cfg EncoderConfig) (encoderBackend, error)

type taggedFactory struct {
	vendor  string // "" means universal (e.g., MFT works on all GPUs)
	factory backendFactory
}

var (
	hardwareFactoriesMu sync.Mutex
	hardwareFactories   []taggedFactory
)

func registerHardwareFactory(factory backendFactory) {
	registerHardwareFactoryForVendor("", factory)
}

func registerHardwareFactoryForVendor(vendor string, factory backendFactory) {
	hardwareFactoriesMu.Lock()
	defer hardwareFactoriesMu.Unlock()
	hardwareFactories = append(hardwareFactories, taggedFactory{vendor: vendor, factory: factory})
}

func NewVideoEncoder(cfg EncoderConfig) (*VideoEncoder, error) {
	cfg = applyDefaults(cfg)
	if err := validateConfig(cfg); err != nil {
		return nil, err
	}

	backend, err := newBackend(cfg)
	if err != nil {
		return nil, err
	}

	return &VideoEncoder{
		cfg:     cfg,
		backend: backend,
	}, nil
}

// usableLocked reports why the backend cannot be used, or nil when it can.
// Close may run at any time on another goroutine, so every method that needs
// the backend checks this under v.mu first.
func (v *VideoEncoder) usableLocked() error {
	switch {
	case v.closed:
		return ErrEncoderClosed
	case v.backend == nil:
		return errEncoderNotInitialized
	default:
		return nil
	}
}

// logEncoderError logs a failed encoder call as a warning, or at debug level
// when the encoder was closed under the caller: that is how a session ends or
// swaps its encoder, not a failure.
func logEncoderError(msg string, err error, attrs ...any) {
	level := slog.LevelWarn
	if errors.Is(err, ErrEncoderClosed) {
		level = slog.LevelDebug
	}
	slog.Log(context.Background(), level, msg, append(attrs, "error", err.Error())...)
}

func (v *VideoEncoder) Encode(frame []byte) ([]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return nil, err
	}
	return v.backend.Encode(frame)
}

// LastConvertDuration returns the most recent pixel-format conversion time of
// the active backend, or 0 when the backend does no CPU conversion.
func (v *VideoEncoder) LastConvertDuration() time.Duration {
	v.mu.Lock()
	defer v.mu.Unlock()
	if p, ok := v.backend.(convertTimingProvider); ok {
		return p.LastConvertDuration()
	}
	return 0
}

func (v *VideoEncoder) SetCodec(codec Codec) error {
	if !codec.valid() {
		return fmt.Errorf("%w: %s", ErrInvalidCodec, codec)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if err := v.backend.SetCodec(codec); err != nil {
		return err
	}
	v.cfg.Codec = codec
	return nil
}

func (v *VideoEncoder) SetQuality(quality QualityPreset) error {
	if !quality.valid() {
		return fmt.Errorf("%w: %s", ErrInvalidQuality, quality)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if err := v.backend.SetQuality(quality); err != nil {
		return err
	}
	v.cfg.Quality = quality
	return nil
}

func (v *VideoEncoder) SetBitrate(bitrate int) error {
	if bitrate <= 0 {
		return ErrInvalidBitrate
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if err := v.backend.SetBitrate(bitrate); err != nil {
		return err
	}
	v.cfg.Bitrate = bitrate
	return nil
}

func (v *VideoEncoder) SetFPS(fps int) error {
	if fps <= 0 {
		return ErrInvalidFPS
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if err := v.backend.SetFPS(fps); err != nil {
		return err
	}
	v.cfg.FPS = fps
	return nil
}

func (v *VideoEncoder) SetDimensions(width, height int) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if err := v.backend.SetDimensions(width, height); err != nil {
		return err
	}
	v.width, v.height = AlignEven(width, height)
	return nil
}

// Dimensions returns the even-aligned size of the last successful
// SetDimensions, or 0x0 if none has succeeded.
func (v *VideoEncoder) Dimensions() (width, height int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.width, v.height
}

func (v *VideoEncoder) SetPixelFormat(pf PixelFormat) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend != nil {
		v.backend.SetPixelFormat(pf)
	}
}

// Close releases the backend. Calls after it return ErrEncoderClosed (or a
// zero value where there is no error to return); a second Close does nothing.
func (v *VideoEncoder) Close() error {
	v.mu.Lock()
	v.closed = true
	backend := v.backend
	v.backend = nil
	v.mu.Unlock()
	if backend == nil {
		return nil
	}
	return backend.Close()
}

// Flush drops all buffered frames from the encoder pipeline and forces the
// next output to be an IDR keyframe. Used on mouse clicks so the viewer
// immediately shows the result of the click instead of displaying stale
// animation frames queued before the click.
func (v *VideoEncoder) Flush() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return
	}
	type flusher interface{ Flush() error }
	if f, ok := v.backend.(flusher); ok {
		if err := f.Flush(); err != nil {
			slog.Warn("Encoder flush failed", "error", err.Error())
		}
	}
}

// ForceKeyframe requests the encoder output an IDR/keyframe as soon as possible.
// If the backend doesn't support it, this is a no-op.
func (v *VideoEncoder) ForceKeyframe() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return err
	}
	if kf, ok := v.backend.(optionalKeyframeForcer); ok {
		return kf.ForceKeyframe()
	}
	return nil
}

// CatchUpIdle gives a backend that holds input frames the chance to push the
// newest frame out while the screen is static. It returns the encoded output,
// or nil when the backend holds nothing owed or does not buffer at all.
func (v *VideoEncoder) CatchUpIdle() ([]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.closed {
		return nil, ErrEncoderClosed
	}
	if cu, ok := v.backend.(optionalIdleCatchUp); ok {
		return cu.CatchUpIdle()
	}
	return nil, nil
}

// RefreshesQuality reports whether the backend itself refines the last picture
// on a static screen, through CatchUpIdle.
func (v *VideoEncoder) RefreshesQuality() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	r, ok := v.backend.(optionalQualityRefresh)
	return ok && r.RefreshesQuality()
}

// DropOldPictures makes sure that no picture given to the encoder so far comes
// out of it any more, for when another monitor or desktop is captured.
func (v *VideoEncoder) DropOldPictures() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if d, ok := v.backend.(optionalOldPictures); ok {
		d.DropOldPictures()
	}
}

// Bitrate returns the target bitrate in bits per second.
func (v *VideoEncoder) Bitrate() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.cfg.Bitrate
}

// IsPermanentlyStalled returns true if the encoder backend has detected an
// unrecoverable stall (e.g., MFT flush recovery repeatedly failed).
func (v *VideoEncoder) IsPermanentlyStalled() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if sd, ok := v.backend.(optionalStallDetector); ok {
		return sd.IsPermanentlyStalled()
	}
	return false
}

// AdvanceStallDetection progresses the stall state machine without a new frame.
// Call during idle periods when no Encode() calls happen but the encoder may
// be mid-stall (consecutiveNilOutputs > 0).
func (v *VideoEncoder) AdvanceStallDetection() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if sd, ok := v.backend.(optionalStallDetector); ok {
		sd.AdvanceStallDetection()
	}
}

func (v *VideoEncoder) BackendName() string {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return ""
	}
	return v.backend.Name()
}

func (v *VideoEncoder) BackendIsHardware() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return false
	}
	return v.backend.IsHardware()
}

func (v *VideoEncoder) BackendIsPlaceholder() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return true
	}
	return v.backend.IsPlaceholder()
}

// IsGPUOnly returns true if the backend rejects CPU pixel data via Encode().
// Used by the capture loop's CPU fallback path to swap to a CPU-capable
// encoder instead of calling Encode() and hitting a guaranteed error.
func (v *VideoEncoder) IsGPUOnly() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return false
	}
	if m, ok := v.backend.(optionalGPUOnlyMarker); ok {
		return m.IsGPUOnly()
	}
	return false
}

func (v *VideoEncoder) SetD3D11Device(device, context uintptr) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend != nil {
		v.backend.SetD3D11Device(device, context)
	}
}

func (v *VideoEncoder) SupportsGPUInput() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.backend == nil {
		return false
	}
	return v.backend.SupportsGPUInput()
}

func (v *VideoEncoder) EncodeTexture(bgraTexture uintptr) ([]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if err := v.usableLocked(); err != nil {
		return nil, err
	}
	return v.backend.EncodeTexture(bgraTexture)
}

func (c Codec) valid() bool {
	switch c {
	case CodecH264, CodecVP9, CodecVP8, CodecAV1:
		return true
	default:
		return false
	}
}

func (q QualityPreset) valid() bool {
	switch q {
	case QualityAuto, QualityLow, QualityMedium, QualityHigh, QualityUltra:
		return true
	default:
		return false
	}
}

func applyDefaults(cfg EncoderConfig) EncoderConfig {
	defaults := DefaultEncoderConfig()
	if cfg.Codec == "" {
		cfg.Codec = defaults.Codec
	}
	if cfg.Quality == "" {
		cfg.Quality = defaults.Quality
	}
	if cfg.Bitrate == 0 {
		cfg.Bitrate = defaults.Bitrate
	}
	if cfg.FPS == 0 {
		cfg.FPS = defaults.FPS
	}
	return cfg
}

func validateConfig(cfg EncoderConfig) error {
	if !cfg.Codec.valid() {
		return fmt.Errorf("%w: %s", ErrInvalidCodec, cfg.Codec)
	}
	if !cfg.Quality.valid() {
		return fmt.Errorf("%w: %s", ErrInvalidQuality, cfg.Quality)
	}
	if cfg.Bitrate <= 0 {
		return ErrInvalidBitrate
	}
	if cfg.FPS <= 0 {
		return ErrInvalidFPS
	}
	return nil
}

func newBackend(cfg EncoderConfig) (encoderBackend, error) {
	if cfg.PreferHardware {
		if backend := tryHardware(cfg); backend != nil {
			slog.Info("Selected hardware H264 encoder",
				"backend", backend.Name(), "gpuVendor", cfg.GPUVendor)
			return backend, nil
		}
		// Hardware was requested but no factory produced a backend. On a cgo
		// macOS build this should not happen (VideoToolbox registers a factory),
		// so logging it makes a missing-cgo or registration gap diagnosable from
		// shipped logs instead of a process sample. See issue #1292.
		hardwareFactoriesMu.Lock()
		registered := len(hardwareFactories)
		hardwareFactoriesMu.Unlock()
		slog.Warn("No hardware H264 encoder available despite PreferHardware, using software",
			"gpuVendor", cfg.GPUVendor, "registeredFactories", registered)
	}
	return newSoftwareEncoder(cfg)
}

func tryHardware(cfg EncoderConfig) encoderBackend {
	hardwareFactoriesMu.Lock()
	factories := append([]taggedFactory(nil), hardwareFactories...)
	hardwareFactoriesMu.Unlock()

	// First pass: try vendor-specific factories matching GPUVendor
	if cfg.GPUVendor != "" {
		for _, tf := range factories {
			if tf.vendor == cfg.GPUVendor {
				backend, err := tf.factory(cfg)
				if err == nil && backend != nil {
					return backend
				}
			}
		}
	}

	// Second pass: try all factories in registration order
	for _, tf := range factories {
		backend, err := tf.factory(cfg)
		if err == nil && backend != nil {
			return backend
		}
	}
	return nil
}
