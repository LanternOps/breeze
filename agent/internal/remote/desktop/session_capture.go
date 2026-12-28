package desktop

import (
	"fmt"
	"image"
	"log/slog"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4/pkg/media"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

const (
	secureDesktopMinFPS        = 20
	secureDesktopMaxFPS        = 30
	secureDesktopKeyframeStall = 900 * time.Millisecond
	secureDesktopKeyframeEvery = 2 * time.Second

	enableFramePixelDiagnostics = false

	startupFrameWarmupWindow = 5 * time.Second
	startupFrameRepaintEvery = 100 * time.Millisecond

	// staticDesktopResendInterval is the minimum interval between frame sends
	// on a static normal desktop. Provides a ~8fps floor to prevent WebRTC
	// jitter accumulation and decoder frame drops during idle periods.
	staticDesktopResendInterval = 125 * time.Millisecond

	// staticDesktopKeyframeEvery forces periodic keyframes during sustained
	// idle so the decoder stays synchronized with cached-frame resends.
	staticDesktopKeyframeEvery = 10 * time.Second

	// maxFrameSizeBytes caps individual encoded frames to prevent sustained
	// bitrate spikes. Must be large enough for IDR keyframes at high resolutions
	// (2560x1440 IDRs are typically 60-150KB). Dropping keyframes causes decoder
	// corruption — garbled blocks and color artifacts until the next IDR arrives.
	maxFrameSizeBytes = 512_000 // 512KB — safe for 1440p IDR keyframes

	// noVideoStopReasonFallback is recorded when the no-video watchdog gives
	// up and exhausts its reattach budget, but the capturer swallowed no
	// specific Win32 failure to explain why (e.g. DXGI, which returns real
	// errors instead of swallowing them as a nil frame). See noVideoStopReason.
	noVideoStopReasonFallback = "screen capture stopped producing frames and did not recover"
)

var encodedFramePool = sync.Pool{
	New: func() any {
		return make([]byte, 0, 64*1024)
	},
}

func getEncodedFrameBuf(size int) []byte {
	buf := encodedFramePool.Get().([]byte)
	if cap(buf) < size {
		// Return the undersized slice so it can still be reused for smaller frames.
		putEncodedFrameBuf(buf)
		return make([]byte, size)
	}
	return buf[:size]
}

func putEncodedFrameBuf(buf []byte) {
	if cap(buf) > 2*1024*1024 {
		return // avoid pooling oversized slices
	}
	encodedFramePool.Put(buf[:0])
}

func secureDesktopMinInterval() time.Duration {
	return time.Second / secureDesktopMinFPS
}

func (s *Session) cacheEncodedFrame(data []byte) {
	if len(data) == 0 {
		return
	}

	cp := getEncodedFrameBuf(len(data))
	copy(cp, data)

	s.lastEncodedMu.Lock()
	old := s.lastEncodedFrame
	s.lastEncodedFrame = cp
	s.lastEncodedMu.Unlock()

	if len(old) != 0 {
		putEncodedFrameBuf(old)
	}
}

func (s *Session) clearCachedEncodedFrame() {
	s.lastEncodedMu.Lock()
	old := s.lastEncodedFrame
	s.lastEncodedFrame = nil
	s.lastEncodedMu.Unlock()
	if len(old) != 0 {
		putEncodedFrameBuf(old)
	}
}

func (s *Session) noteVideoWrite() {
	s.lastVideoWriteUnixNano.Store(time.Now().UnixNano())
}

// maxSampleDuration caps the per-sample RTP duration so a pathological clock
// reading (or a very long idle gap) can't produce an absurd timestamp jump.
const maxSampleDuration = 10 * time.Second

// sampleDuration returns the wall-clock time elapsed since the previous video
// sample was written, for use as the pion media.Sample Duration. pion advances
// the RTP timestamp by Duration*clockRate per sample, so feeding *real elapsed
// time* (instead of a fixed 1/fps) keeps the RTP media clock tracking wall-clock
// even when frames are skipped during static periods. With the old fixed value,
// every skipped frame made the media clock fall behind wall-clock, which inflates
// the receiver's jitter estimate / playout delay and shows up as latency that
// climbs after idle. Falls back to the nominal frame duration for the first frame
// or on a backwards/zero clock delta, and caps very long gaps.
func (s *Session) sampleDuration(fallback time.Duration) time.Duration {
	last := s.lastSampleNanos.Load()
	if last == 0 {
		return fallback
	}
	elapsed := time.Since(time.Unix(0, last))
	if elapsed < time.Millisecond {
		return fallback
	}
	if elapsed > maxSampleDuration {
		return maxSampleDuration
	}
	return elapsed
}

// noteSampleWrite records the wall-clock time of an actual RTP sample write,
// for sampleDuration. Call this (not just noteVideoWrite) after every real
// WriteSample so the media-clock pacing sees true inter-frame gaps.
func (s *Session) noteSampleWrite() {
	s.lastSampleNanos.Store(time.Now().UnixNano())
}

func clampSecureDesktopFPS(fps int) int {
	if fps < secureDesktopMinFPS {
		return secureDesktopMinFPS
	}
	if fps > secureDesktopMaxFPS {
		return secureDesktopMaxFPS
	}
	return fps
}

func (s *Session) shouldForceSecureKeyframe(lastSecureKeyframe time.Time) bool {
	if s.encoder.Load() == nil || time.Since(lastSecureKeyframe) < secureDesktopKeyframeEvery {
		return false
	}
	lastWrite := s.lastVideoWriteUnixNano.Load()
	if lastWrite == 0 {
		return true
	}
	return time.Since(time.Unix(0, lastWrite)) >= secureDesktopKeyframeStall
}

func (s *Session) maybeResendCachedFrameOnSecureDesktop(cap ScreenCapturer, frameDuration time.Duration) bool {
	dsn, ok := cap.(DesktopSwitchNotifier)
	if !ok || !dsn.OnSecureDesktop() || s.capturerSwapped.Load() {
		return false
	}

	minInterval := secureDesktopMinInterval()
	last := s.lastVideoWriteUnixNano.Load()
	if last != 0 && time.Since(time.Unix(0, last)) < minInterval {
		return false
	}

	s.lastEncodedMu.RLock()
	cached := s.lastEncodedFrame
	if len(cached) == 0 {
		s.lastEncodedMu.RUnlock()
		return false
	}
	// Copy before releasing the lock so pooled backing memory cannot be recycled
	// by cacheEncodedFrame while WriteSample is in progress.
	frame := make([]byte, len(cached))
	copy(frame, cached)
	size := len(frame)
	s.lastEncodedMu.RUnlock()
	sample := media.Sample{
		Data:     frame,
		Duration: s.sampleDuration(frameDuration),
	}
	if err := s.videoTrack.WriteSample(sample); err != nil {
		slog.Debug("Failed to resend cached secure-desktop frame", "session", s.id, "error", err.Error())
		return false
	}
	s.metrics.RecordSend(size)
	s.noteVideoWrite()
	s.noteSampleWrite()
	return true
}

// maybeResendCachedFrameOnIdle bumps the capture-alive heartbeat on a normal
// (non-secure) desktop that has had no dirty rects for longer than the idle
// threshold. It intentionally does NOT retransmit the last encoded frame.
//
// We used to retransmit the cached H264 sample every ~125ms to keep a minimum
// framerate floor, but debug logging on Windows Server 2022 (OpenH264, 1024x768)
// confirmed the browser decodes every resend — framesDecoded climbed in lock-
// step with the agent's sent counter even while captured/encoded held flat.
// Resending a P-frame lets the decoder re-apply motion deltas against its
// drifted reference and paints garbage over static text; resending the cached
// IDR just replays an older screen state on top of any newer P-frames. The
// jitter buffer does not need "keepalive samples" — it is happy to hold the
// last decoded frame indefinitely.
//
// We still bump lastVideoWriteUnixNano so the no-video capture watchdog does
// not confuse "screen is idle, DXGI has no dirty rects" with "capture thread
// is stuck," which would otherwise force a DXGI reattach every ~5s. A proper
// fix for that overload (capture-alive vs sample-written are different
// signals) is tracked as a follow-up.
func (s *Session) maybeResendCachedFrameOnIdle(frameDuration time.Duration) bool {
	_ = frameDuration
	last := s.lastVideoWriteUnixNano.Load()
	if last == 0 {
		return false
	}
	if time.Since(time.Unix(0, last)) < staticDesktopResendInterval {
		return false
	}
	s.noteVideoWrite()
	return false
}

// shouldForceStaticKeyframe reports whether the DXGI loop arms its periodic
// keyframe on a static normal desktop: after 30 idle iterations, then every
// staticDesktopKeyframeEvery. It was added to keep the decoder in step with
// cached-frame resends; an armed keyframe is applied to the next input, so on
// a static screen it costs nothing until the next change, which is then coded
// as an IDR.
//
// A software encoder never gets it (#11639). In this loop that is the
// software MFT fed through the GPU converter (OpenH264 has no GPU input and
// runs the CPU branch, which never had the periodic keyframe). Under CBR an
// IDR re-codes the whole picture within a frame's budget, so every change
// after an idle second (a clock tick) would come out as a coarse full frame
// and trigger a quality refresh. Viewer PLI/FIR and request_keyframe still
// force keyframes on demand.
func shouldForceStaticKeyframe(enc *VideoEncoder, onSecure bool, consecutiveSkips int, sinceLast time.Duration) bool {
	if enc == nil || onSecure || consecutiveSkips < 30 || !enc.BackendIsHardware() {
		return false
	}
	return sinceLast >= staticDesktopKeyframeEvery
}

// Fresh frames: a picture for a viewer that asks, also on a still screen.
//
// The capture path sends nothing while the screen does not change, so
// ForceKeyframe alone, which marks the next encoded frame, leaves a viewer
// without a picture until something moves. A request (request_keyframe,
// PLI/FIR) and the time after a monitor switch therefore ask the capture
// goroutine for one freshly ENCODED frame of the current picture. The cached
// encoded frame is never used for it (see maybeResendCachedFrameOnIdle).
const (
	// freshKeyframeInterval is the least time between two answered requests: at
	// most two keyframes a second for a session, whoever asks and how often. An
	// IDR re-codes the whole picture, so on a slow line a viewer that keeps
	// losing packets and asking again must not be answered every time.
	freshKeyframeInterval = 500 * time.Millisecond
	// freshKeyframeTimeout ends the work on a request whose keyframe could not
	// be written.
	freshKeyframeTimeout = time.Second
	// freshRetryEvery is how often an open request marks the next frame as a
	// keyframe again (an encoder may drop the marked one, as OpenH264's rate
	// control does) and asks for a repaint again. Not on every frame: an encoder
	// that holds frames would return one keyframe for each mark.
	freshRetryEvery = 250 * time.Millisecond
	// freshLineMargin and freshKeyframeMaxPause bound freshPause: two answers
	// are at least this many times apart what the line needs for the first one.
	freshLineMargin       = 1.5
	freshKeyframeMaxPause = 5 * time.Second
	// freshWarnEvery is the least time between two warnings about a request
	// that could not be answered.
	freshWarnEvery = time.Minute
	// repaintFrameWindow is how long a frame may be the work of a repaint for a
	// fresh frame, and so no sign that the picture changed.
	repaintFrameWindow = time.Second

	// An answer is a keyframe squeezed into the rate control's budget, so it is
	// coarser than the picture before it. The unchanged picture is encoded
	// again refineCount times over about 2 s to win that back, where the
	// encoder does not do it by itself (qualityRefresh). On a slower line than
	// refineMinBitrate it gains next to nothing.
	refineCount      = 30
	refineEvery      = 66 * time.Millisecond
	refineMinBitrate = 1_000_000

	// After monitor_switched the picture is sent at 0, 400, 800 and 1200 ms. A
	// viewer takes a frame for the new monitor's only some time after the
	// message, and on a still screen no other frame would follow.
	monitorResendEvery  = 400 * time.Millisecond
	monitorResendCount  = 4
	monitorResendWindow = 1500 * time.Millisecond
)

// requestDesktopRepaint is forceDesktopRepaint; a var so tests can see it.
var requestDesktopRepaint = forceDesktopRepaint

// onOrdinaryDesktop reports whether the ordinary desktop is on the screen right
// now, and that this could be read. Only Windows has others. A var for tests.
var onOrdinaryDesktop = func() bool {
	return runtime.GOOS != "windows" || isOrdinaryDesktop(getCurrentInputDesktopName())
}

// freshFrames is the state of the fresh frames. Capture goroutine only.
type freshFrames struct {
	// keyframe: a request was taken and its keyframe is not written yet. It is
	// given up at deadline.
	keyframe bool
	deadline time.Time
	// notBefore is when the next request may be taken.
	notBefore time.Time
	// markedAt and markedOn are the last ForceKeyframe for this request, and
	// repaintAt its last repaint.
	markedAt  time.Time
	markedOn  *VideoEncoder
	repaintAt time.Time
	// encoderDropped: the encoder's older pictures were dropped for this request.
	encoderDropped bool
	// repaintedAt is the last repaint for any request, warnedAt the last
	// warning about one that was given up.
	repaintedAt time.Time
	warnedAt    time.Time

	// refine is how many more times the picture of the last answer is encoded,
	// the next time at refineAt.
	refine   int
	refineAt time.Time

	// picture: a re-send after a monitor switch is due and not written yet. Any
	// frame does; it need not be a keyframe.
	picture bool
	// switchedAt is the monitorSwitchedAt the re-sends count from, resends how
	// many of them have come due, and otherFrame whether a frame that was not a
	// re-send was written since the last one came due.
	switchedAt int64
	resends    int
	otherFrame bool

	// notActivity: the last written frame came soon after a repaint for one of
	// these, so it is no sign that something changed on the screen.
	notActivity bool

	// kept is the last frame a tight-loop (DXGI) capturer delivered on the CPU
	// path, and keptFrom that capturer. Such a capturer delivers every change
	// once, so while it reports nothing new this is the current picture.
	kept     *image.RGBA
	keptFrom ScreenCapturer

	// screenshotTook: a one-shot screenshot took a frame of such a capturer,
	// and the stream has not captured since (replaceScreenshotFrame).
	screenshotTook bool
}

// requestFreshFrame asks for one freshly encoded keyframe of the current
// picture, not before due. Requests that are still open fold into one, at the
// earliest time. Safe from any goroutine.
func (s *Session) requestFreshFrame(due time.Time) {
	want := due.UnixNano()
	for {
		open := s.freshFrameDue.Load()
		if open != 0 && open <= want {
			return
		}
		if s.freshFrameDue.CompareAndSwap(open, want) {
			return
		}
	}
}

// takeFreshFrameRequest clears the open request if it is due.
func (s *Session) takeFreshFrameRequest(now time.Time) bool {
	due := s.freshFrameDue.Load()
	// When the swap fails, an earlier request has just replaced this one; the
	// next iteration takes it.
	return due != 0 && due <= now.UnixNano() && s.freshFrameDue.CompareAndSwap(due, 0)
}

// wantFreshFrame runs once per capture iteration, before the capture, and
// reports whether the picture must be encoded and sent even if it has not
// changed. It stays true until noteFreshFrameWritten sees the frame go out or
// the time for it is over. Capture goroutine only.
func (s *Session) wantFreshFrame(enc *VideoEncoder) bool {
	f := &s.fresh
	now := time.Now()
	s.advanceMonitorResend(now)

	if f.keyframe && now.After(f.deadline) {
		if f.warnedAt.IsZero() || now.Sub(f.warnedAt) >= freshWarnEvery {
			f.warnedAt = now
			slog.Warn("No keyframe could be sent for the viewer's request",
				"session", s.id, "backend", enc.BackendName())
		}
		f.keyframe = false
		f.notBefore = now.Add(freshKeyframeInterval)
	}
	switch {
	case f.keyframe:
		// A request that came in meanwhile is answered by the same keyframe,
		// which is still to be written.
		s.takeFreshFrameRequest(now)
	case !now.Before(f.notBefore) && s.takeFreshFrameRequest(now):
		s.openKeyframeRequest(now)
	}
	if f.keyframe && (f.markedOn != enc || now.Sub(f.markedAt) >= freshRetryEvery) {
		if err := enc.ForceKeyframe(); err != nil {
			logEncoderError("Failed to force the requested keyframe", err, "session", s.id)
		}
		f.markedOn, f.markedAt = enc, now
	}
	return f.keyframe || f.picture || s.refineNow(enc, now)
}

// refineNow claims one encode of the refinement when it is due. The attempt
// counts whatever the encoder makes of it. A request that is waiting for its
// time ends the refinement: its keyframe needs the line.
func (s *Session) refineNow(enc *VideoEncoder, now time.Time) bool {
	f := &s.fresh
	if f.refine == 0 {
		return false
	}
	if s.freshFrameDue.Load() != 0 || enc.Bitrate() < refineMinBitrate {
		f.refine = 0
		return false
	}
	if now.Before(f.refineAt) {
		return false
	}
	f.refine--
	f.refineAt = now.Add(refineEvery)
	return true
}

// openKeyframeRequest starts the work on one keyframe.
func (s *Session) openKeyframeRequest(now time.Time) {
	f := &s.fresh
	f.keyframe = true
	f.deadline = now.Add(freshKeyframeTimeout)
	f.markedOn = nil
	f.repaintAt = time.Time{}
	f.encoderDropped = false
}

// freshPause is how long the next request waits after an answer of size bytes:
// as long as the line needs for it at bitrate, with a margin. Keyframes that
// come faster than that only make it lose more, and the viewer ask again.
func freshPause(size, bitrate int) time.Duration {
	if bitrate <= 0 {
		return freshKeyframeInterval
	}
	need := time.Duration(freshLineMargin * float64(size*8) / float64(bitrate) * float64(time.Second))
	return min(max(need, freshKeyframeInterval), freshKeyframeMaxPause)
}

// noteScreenChanged records a frame that shows a real change, or a change of
// monitor or desktop: a new still period starts with it (see answerPictureLoss).
func (s *Session) noteScreenChanged() {
	s.fresh.refine = 0
	s.idleAnswered.Store(false)
}

// fromRepaint reports whether a frame delivered now may be the work of a
// repaint for a fresh frame.
func (f *freshFrames) fromRepaint(now time.Time) bool {
	return now.Sub(f.repaintedAt) < repaintFrameWindow
}

// advanceMonitorResend makes the re-sends after a monitor switch due. One is
// left out when another frame went out since the one before it.
func (s *Session) advanceMonitorResend(now time.Time) {
	f := &s.fresh
	at := s.monitorSwitchedAt.Load()
	if at == 0 || s.capturerSwapped.Load() {
		return // the loop still has to take the new capturer
	}
	if at != f.switchedAt {
		f.switchedAt, f.resends = at, 0
		f.otherFrame = false // the viewer takes frames up to now for the old monitor's
	}
	since := now.Sub(time.Unix(0, at))
	if since > monitorResendWindow {
		f.resends = monitorResendCount
		f.picture = false
		return
	}
	due := false
	for f.resends < monitorResendCount && since >= time.Duration(f.resends)*monitorResendEvery {
		f.resends++
		due = true
	}
	if !due {
		return
	}
	if !f.otherFrame {
		f.picture = true
		f.repaintAt = time.Time{}
	}
	f.otherFrame = false
}

// noteFreshFrameWritten records a frame written to the video track. Only this
// completes a request: the encoder may hold or drop what it is given, and the
// write may fail.
func (s *Session) noteFreshFrameWritten(h264Data []byte) {
	f := &s.fresh
	now := time.Now()
	// One repaint can bring more than one frame.
	f.notActivity = now.Sub(f.repaintAt) < freshRetryEvery
	if f.picture {
		f.picture = false
	} else {
		f.otherFrame = true
	}
	switch {
	case !f.keyframe:
	case h264ContainsIDR(h264Data):
		f.keyframe = false
		f.notBefore = now.Add(freshKeyframeInterval)
		if enc := s.encoder.Load(); enc != nil {
			f.notBefore = now.Add(freshPause(len(h264Data), enc.Bitrate()))
			if !enc.RefreshesQuality() {
				f.refine, f.refineAt = refineCount, now.Add(refineEvery)
			}
		}
	default:
		// An older frame that was still in the encoder (AMF and the hardware MFT
		// give each frame out with the next one). The keyframe needs one more
		// frame behind it: do not wait for the next repaint.
		f.repaintAt = time.Time{}
	}
}

// keepsDesktop runs after each capture, before anything is encoded or sent. The
// capture may just have found that another desktop is on the screen; the switch
// is then handled first, which drops what is left of the old one. It reports false when that replaced the encoder, and the
// iteration has to end. Capture goroutine only.
func (s *Session) keepsDesktop(enc *VideoEncoder) bool {
	s.handleDesktopSwitch()
	return s.encoder.Load() == enc
}

// unchangedPicture returns the current picture from a capturer that has just
// reported "no new frame", or nil after asking the desktop to repaint when
// there is no way to get it. A kept picture is used only on the ordinary
// desktop. A refinement is not worth a repaint.
func (s *Session) unchangedPicture(cap ScreenCapturer) *image.RGBA {
	if lp, ok := cap.(LatestFrameProvider); ok {
		img, err := lp.CaptureLatest()
		if err != nil {
			slog.Warn("Latest frame unavailable for the viewer's request", "session", s.id, "error", err.Error())
			return nil
		}
		return img
	}
	f := &s.fresh
	if f.kept != nil && !onOrdinaryDesktop() {
		s.dropKeptFrame()
	}
	if f.kept != nil && f.keptFrom == cap {
		// The capturer may have started over at another size, or fallen back
		// to GDI, since.
		h, tight := cap.(TightLoopHint)
		if w, ht, err := cap.GetScreenBounds(); err == nil && tight && h.TightLoop() &&
			w == f.kept.Rect.Dx() && ht == f.kept.Rect.Dy() {
			img := f.kept
			f.kept, f.keptFrom = nil, nil // retireFrame keeps it again
			return img
		}
	}
	if f.keyframe || f.picture {
		s.repaintForFreshFrame()
	}
	return nil
}

// repaintForFreshFrame asks the desktop to repaint, so that DXGI delivers a
// frame, every freshRetryEvery while a fresh frame is due. On a desktop
// without windows a repaint may bring none; the mouse is not nudged here,
// because that would act on the desktop of the person at the device.
func (s *Session) repaintForFreshFrame() {
	f := &s.fresh
	if now := time.Now(); now.Sub(f.repaintAt) >= freshRetryEvery {
		f.repaintAt, f.repaintedAt = now, now
		requestDesktopRepaint()
	}
}

// retireFrame disposes of a CPU frame after encoding: a tight-loop capturer's
// is kept for unchangedPicture, any other goes back to the pool.
func (s *Session) retireFrame(cap ScreenCapturer, img *image.RGBA, tightLoop bool) {
	s.dropKeptFrame()
	if tightLoop {
		s.fresh.kept, s.fresh.keptFrom = img, cap
		return
	}
	captureImagePool.Put(img)
}

func (s *Session) dropKeptFrame() {
	captureImagePool.Put(s.fresh.kept)
	s.fresh.kept, s.fresh.keptFrom = nil, nil
}

// takeCapturerSwap takes a pending monitor switch, exactly once whichever loop
// gets to it: it closes the old capturers (this goroutine is outside a capture
// here), points the encoder at the new one and opens a keyframe request for
// its picture. Capture goroutine only.
func (s *Session) takeCapturerSwap() (newCap ScreenCapturer, swapped bool) {
	if !s.capturerSwapped.CompareAndSwap(true, false) {
		return nil, false
	}
	s.mu.Lock()
	var closing []ScreenCapturer
	var held []ScreenCapturer
	for _, oc := range s.oldCapturers {
		if s.cursorStreamNeeds(oc) {
			held = append(held, oc) // doCleanup closes it
		} else {
			closing = append(closing, oc)
		}
	}
	s.oldCapturers = held
	newCap = s.capturer
	s.mu.Unlock()
	for _, oc := range closing {
		if err := oc.Close(); err != nil {
			slog.Warn("Failed to close the old monitor's capturer", "session", s.id, "error", err.Error())
		}
	}

	s.dropKeptFrame()
	s.clearCachedEncodedFrame()
	s.noteScreenChanged()
	s.gpuEncodeErrors = 0
	s.frameIdx = 0 // reset so first frames after switch are logged

	tightLoop := false
	if h, ok := newCap.(TightLoopHint); ok {
		tightLoop = h.TightLoop()
	}
	if enc := s.encoder.Load(); enc != nil {
		// What the encoder keeps, or has not given out yet, shows the old monitor.
		enc.DropOldPictures()
		// Also from the ticker loop: the DXGI loop may take over next, and it
		// would not see this swap any more.
		if tp, ok := newCap.(TextureProvider); ok {
			enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())
		}
		if w, h, err := newCap.GetScreenBounds(); err != nil {
			slog.Warn("No bounds for the new monitor; the encoder follows its first frame",
				"session", s.id, "error", err.Error())
		} else if w, h = AlignEven(w, h); w > 0 && h > 0 {
			if tightLoop {
				// DXGI frames have exactly this size. Elsewhere (macOS) they can
				// differ, and followFrameGeometry adopts the first frame's size.
				s.adoptCaptureSize(newCap, w, h)
			}
			// followFrameGeometry then finds the encoder at the right size.
			if ew, eh := enc.Dimensions(); ew == w && eh == h {
				// An encoder that runs at this size stays as it is. One that is
				// not running (the MFT, after a failed start) starts now and not
				// with the first frame, so that the loop sees whether it is hardware.
				if err := enc.SetDimensions(w, h); err != nil {
					slog.Warn("Failed to set encoder dimensions after monitor switch", "session", s.id, "error", err.Error())
				}
			} else {
				s.ensureEncoderDimensions(enc, w, h)
			}
		}
	}
	// Not held back by notBefore: this is the switch, not one more request.
	s.openKeyframeRequest(time.Now())
	// The first repaint (in switchMonitor) may have been consumed by a stale
	// capture iteration on the old capturer.
	requestDesktopRepaint()
	return newCap, true
}

// cursorStreamNeeds reports whether closing cap would end the cursor stream:
// cursorStreamLoop reads the pointer from the capturer the session started
// with, and on Linux that needs its connection. Windows reads the pointer
// without the capturer's resources.
func (s *Session) cursorStreamNeeds(cap ScreenCapturer) bool {
	if cap == nil || cap != s.cursorSource {
		return false
	}
	_, hasCursor := cap.(CursorProvider)
	_, dxgi := cap.(TightLoopHint)
	return hasCursor && !dxgi
}

// captureLoop continuously captures and sends encoded H264 frames.
// Dispatches between DXGI tight-loop and ticker-paced modes. Mode switches
// return to this function instead of calling each other recursively, avoiding
// unbounded stack growth on repeated desktop switches.
func (s *Session) captureLoop() {
	// Attach the capture goroutine to the input desktop. On Windows, this pins
	// the goroutine to a single OS thread and calls SetThreadDesktop so that
	// both DXGI and GDI capture work in helper processes spawned into user
	// sessions (Session 0 → Session 1 SYSTEM helper).
	prepareCaptureThread()

	// One-shot screenshots are served from this goroutine from now on
	// (#12624). On exit, including a panic, fail whatever is still pending
	// rather than leave a caller waiting out its timeout.
	busy := s.screenshots.markLoopStarted()
	defer s.screenshots.markLoopExited()
	if !s.awaitScreenshotBeforeLoop(busy) {
		return
	}

	s.mu.RLock()
	cap := s.capturer
	s.mu.RUnlock()

	mode := captureModeTicker
	if h, ok := cap.(TightLoopHint); ok && h.TightLoop() {
		mode = captureModeDXGI
	}

	for mode != captureModeStopped {
		switch mode {
		case captureModeDXGI:
			mode = s.captureLoopDXGI()
		case captureModeTicker:
			mode = s.captureLoopTicker()
		}
	}
}

// noVideoStopReason builds the reason passed to Session.StopWithReason when
// the no-video watchdog exhausts its reattach budget (#5300). It prefers the
// last Win32 error the capturer swallowed as a nil frame — the same detail
// describeCaptureFailure attaches on the startup probe path — and falls back
// to a generic description when the capturer recorded none (e.g. DXGI).
func noVideoStopReason(capturer ScreenCapturer, wake *displayWakeHold) string {
	if reason := swallowedCaptureError(capturer); reason != "" {
		return reason
	}
	// #10874: a display that is asleep or gone explains the outage better
	// than the generic text, and the two need opposite fixes.
	if reason := wake.stopReason(displayPower); reason != "" {
		return reason
	}
	return noVideoStopReasonFallback
}

// captureLoopDXGI runs a tight loop driven by DXGI's AcquireNextFrame blocking.
// No ticker — capture calls block until a new frame is available or timeout.
// Returns the next captureMode when a mode switch is needed.
func (s *Session) captureLoopDXGI() captureMode {
	fps := s.getFPS()
	frameDuration := time.Second / time.Duration(fps)
	hwChecked := false
	s.mu.RLock()
	initCap := s.capturer
	s.mu.RUnlock()
	tp, hasTP := initCap.(TextureProvider)
	gpuDisabled := false
	swCapped := false

	// Dynamic FPS scaling: track consecutive "no new frame" iterations.
	// After idleThreshold consecutive skips (~3s of static screen), enter idle
	// mode with longer sleep to save CPU/GPU. Reset on first new frame or input.
	const idleThreshold = 180               // ~3s at 60fps
	const idleSleep = 16 * time.Millisecond // one frame at 60fps — responsive wake-up
	consecutiveSkips := 0
	wasIdle := false

	var lastRepaintTime time.Time
	var lastSecureKeyframe time.Time
	var lastIdleKeyframe time.Time
	startupWarmupUntil := time.Now().Add(startupFrameWarmupWindow)
	var lastStartupRepaint time.Time

	// startupStallDeadline: if the encoder hasn't produced ANY output within
	// 3 seconds of session start, bypass the MFT's internal stall detection
	// and swap to software immediately. This prevents Intel Quick Sync and
	// other hardware MFTs that stall on init from blocking the viewer for
	// the full multi-flush-cycle detection window.
	startupStallDeadline := time.Now().Add(3 * time.Second)
	startupStallChecked := false

	// noVideoWatchdog: when the user logs in at the lock screen, Windows
	// destroys the Winlogon desktop and the capture thread's desktop handle
	// becomes stale. checkDesktopSwitch can silently return early (empty
	// names, failed OpenInputDesktop) and never detect the transition, so we
	// keep producing empty frames. If >3s pass with no video AND we've been
	// producing video before, force a thread-desktop re-attach + capturer
	// reinit. This runs inside the pinned capture goroutine so
	// SetThreadDesktop is legal.
	var wd reattachWatchdog
	const noVideoReattachTimeout = 3 * time.Second
	const reattachCooldown = 5 * time.Second

	for {
		loopStart := time.Now()
		select {
		case <-s.done:
			return captureModeStopped
		default:
		}

		// If a mouse click occurred, flush the encoder pipeline to drop stale
		// buffered frames and force an IDR so the click result appears instantly.
		if s.clickFlush.CompareAndSwap(true, false) {
			if enc := s.encoder.Load(); enc != nil {
				enc.Flush()
			}
			consecutiveSkips = 0 // exit idle on click
		}

		// No-video watchdog: if video output has been stalled for >3s and
		// we're past the reattach cooldown, forcibly re-attach the capture
		// thread to the current input desktop and reinit the capturer.
		if lastWriteNanos := s.lastVideoWriteUnixNano.Load(); lastWriteNanos != 0 {
			lastWrite := time.Unix(0, lastWriteNanos)
			if time.Since(lastWrite) > noVideoReattachTimeout &&
				time.Since(wd.lastAttempt) > reattachCooldown {
				if wd.evaluate(s.id, lastWriteNanos) {
					// Spawn StopWithReason() in a goroutine because it waits on the capture goroutine via s.wg — calling inline would deadlock.
					// #5300: pass the last swallowed capture error (if any) so the
					// ended-session text names the real failure instead of the
					// generic text, matching what the startup probe path already does.
					s.mu.RLock()
					capturer := s.capturer
					s.mu.RUnlock()
					go rtcguard.Func1("session stop", s.StopWithReason)(noVideoStopReason(capturer, s.displayWake))
					return captureModeStopped
				}
				wd.recordAttempt(lastWriteNanos)
				slog.Warn("Capture watchdog: no video output, forcing desktop re-attach",
					"session", s.id,
					"sinceLastWrite", time.Since(lastWrite).Round(time.Millisecond))
				switchThreadToInputDesktop()
				s.mu.RLock()
				capForReattach := s.capturer
				s.mu.RUnlock()
				// Wake the display before the rebuild (#10874).
				s.displayWake.nudge()
				if r, ok := capForReattach.(interface{ ForceReattach() }); ok {
					r.ForceReattach()
					// Reset GPU path state so the encoder rebinds to the new
					// D3D11 device created inside ForceReattach.
					tp, hasTP = capForReattach.(TextureProvider)
					gpuDisabled = false
					if enc := s.encoder.Load(); hasTP && enc != nil {
						enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())
						_ = enc.ForceKeyframe()
					}
				}
				consecutiveSkips = 0
				wasIdle = false
			}
		}

		// Any input event (mouse_move, key_down, scroll, etc.) exits idle mode
		// so the capture loop polls at full speed while the user is interacting.
		if s.inputActive.CompareAndSwap(true, false) {
			if consecutiveSkips >= idleThreshold {
				wasIdle = false
			}
			consecutiveSkips = 0
		}

		// Monitor switch: re-read capturer and reinitialize GPU pipeline state.
		if newCap, ok := s.takeCapturerSwap(); ok {
			tp, hasTP = newCap.(TextureProvider)
			gpuDisabled = false
			hwChecked = false
			consecutiveSkips = 0
			wasIdle = false
		}

		// Check for desktop switch (Default ↔ Winlogon) and adjust offsets/keyframe
		s.handleDesktopSwitch()

		// Force repaints on the secure desktop — static screens (lock, UAC,
		// security options) don't generate dirty rects naturally.
		// Also send a zero-delta input nudge to trigger secure UI paint.
		// Throttled to once per 500ms to avoid hammering the compositor.
		s.mu.RLock()
		currentCap := s.capturer
		s.mu.RUnlock()
		onSecure := false
		if dsn, ok := currentCap.(DesktopSwitchNotifier); ok {
			onSecure = dsn.OnSecureDesktop()
		}

		// Startup warm-up: on static displays (headless servers, lock screens)
		// DXGI may produce zero dirty rects. InvalidateRect alone doesn't
		// work on windowless desktops (no HWNDs to receive WM_PAINT). Use
		// nudgeSecureDesktop() (mouse jiggle) unconditionally — the SendInput
		// triggers DWM compositor repaints that produce dirty rects for DXGI.
		if s.lastVideoWriteUnixNano.Load() == 0 && time.Now().Before(startupWarmupUntil) && time.Since(lastStartupRepaint) >= startupFrameRepaintEvery {
			nudgeSecureDesktop()
			forceDesktopRepaint()
			lastStartupRepaint = time.Now()
		}

		if onSecure {
			if time.Since(lastRepaintTime) >= 500*time.Millisecond {
				nudgeSecureDesktop()
				forceDesktopRepaint()
				lastRepaintTime = time.Now()
			}
			// Only force keyframes when output appears stalled on secure desktop.
			if s.shouldForceSecureKeyframe(lastSecureKeyframe) {
				if enc := s.encoder.Load(); enc != nil {
					_ = enc.ForceKeyframe()
				}
				lastSecureKeyframe = time.Now()
			}
		}

		// Periodic keyframe during normal desktop idle (see
		// shouldForceStaticKeyframe).
		if enc := s.encoder.Load(); shouldForceStaticKeyframe(enc, onSecure, consecutiveSkips, time.Since(lastIdleKeyframe)) {
			_ = enc.ForceKeyframe()
			lastIdleKeyframe = time.Now()
		}

		// Startup stall guard: if the hardware encoder hasn't produced ANY
		// output within 3s of session start, swap to software immediately.
		// This catches Intel Quick Sync and other hardware MFTs that accept
		// input but never produce output, without waiting for the MFT's
		// internal multi-flush-cycle detection (~5s).
		if !startupStallChecked && time.Now().After(startupStallDeadline) {
			startupStallChecked = true
			if s.lastVideoWriteUnixNano.Load() == 0 {
				if enc := s.encoder.Load(); enc != nil && enc.BackendIsHardware() {
					slog.Warn("Startup stall: no encoder output within 3s, swapping to software",
						"session", s.id, "backend", enc.BackendName())
					s.swapToSoftwareEncoder()
				}
			}
		}

		// If the capturer falls back to a non-blocking mode (e.g. DXGI→GDI),
		// switch to the ticker loop to avoid spinning.
		if h, ok := currentCap.(TightLoopHint); ok && !h.TightLoop() {
			slog.Info("Capturer no longer supports tight loop, switching to ticker loop", "session", s.id)
			return captureModeTicker
		}

		if enc := s.encoder.Load(); !hwChecked && enc != nil && enc.BackendIsHardware() && !onSecure {
			hwChecked = true
			targetFPS := maxFrameRate
			if fps < targetFPS {
				fps = targetFPS
				s.mu.Lock()
				s.fps = targetFPS
				s.mu.Unlock()
				enc.SetFPS(targetFPS)
				frameDuration = time.Second / time.Duration(fps)
				slog.Info("Uncapped FPS for hardware encoder",
					"session", s.id, "fps", fps)
			}
		}

		newFPS := s.getFPS()
		if onSecure {
			newFPS = clampSecureDesktopFPS(newFPS)
		}
		if newFPS != fps {
			fps = newFPS
			frameDuration = time.Second / time.Duration(fps)
			if enc := s.encoder.Load(); enc != nil {
				if err := enc.SetFPS(fps); err != nil {
					slog.Debug("Failed to apply dynamic FPS to encoder", "session", s.id, "fps", fps, "error", err.Error())
				}
			}
		}

		// A pending one-shot screenshot takes this iteration's capture (#12624).
		// Here the loop holds no frame, and the capturer swap and desktop
		// switch above have run. The stream resumes next iteration, after the
		// top-of-loop checks: a recovery that the capture signals as a desktop
		// switch is seen there, like one of the stream's own captures.
		if s.serveScreenshotRequest() {
			consecutiveSkips = 0 // the stream missed a frame; poll at full rate
			wasIdle = false
			if elapsed := time.Since(loopStart); elapsed < frameDuration {
				time.Sleep(frameDuration - elapsed)
			}
			continue
		}

		// Prefer the GPU path when it works; fall back to CPU on any GPU error.
		frameSent := false
		encForGPU := s.encoder.Load()
		if hasTP && !gpuDisabled && encForGPU != nil && encForGPU.SupportsGPUInput() &&
			!s.followBoundsGeometry(currentCap, encForGPU) {
			// The encoder could not be resized to the new mode yet (#11754):
			// skip this iteration rather than encode a texture of another size.
			if elapsed := time.Since(loopStart); elapsed < frameDuration {
				time.Sleep(frameDuration - elapsed)
			}
			continue
		}
		if hasTP && !gpuDisabled && encForGPU != nil && encForGPU.SupportsGPUInput() {
			handled, disable, sent := s.captureAndSendFrameGPU(tp, frameDuration)
			if disable {
				gpuDisabled = true
				slog.Warn("GPU capture disabled, falling back to CPU Capture() path", "session", s.id)
				// Software MFT can't sustain high bitrate/FPS — cap the ABR
				// to reduce buffering stalls from rate-control pressure.
				if !swCapped && s.adaptive != nil {
					swCapped = true
					s.adaptive.CapForSoftwareEncoder()
				}
			}
			if handled {
				frameSent = sent
				sleepDur := frameDuration
				if sent && s.fresh.notActivity {
					// A frame for the viewer's request says nothing about activity on
					// the screen: like the idle catch-up, it leaves the idle
					// tracking alone, so it causes no second keyframe and no
					// bitrate reset.
				} else if !frameSent {
					if onSecure {
						frameSent = s.maybeResendCachedFrameOnSecureDesktop(currentCap, frameDuration)
					}
					consecutiveSkips++
					if consecutiveSkips >= idleThreshold {
						sleepDur = idleSleep // idle mode: poll less often
					}
					// Minimum framerate floor: on normal desktops, resend the
					// last cached frame every 500ms to prevent jitter climbing
					// and decoder frame drops during static-screen idle.
					if !onSecure && !frameSent {
						if s.maybeResendCachedFrameOnIdle(frameDuration) {
							frameSent = true
							// Nudge DXGI so it may produce a fresh frame next iteration
							forceDesktopRepaint()
						}
					}
					// Check for encoder stall during idle. The MFT stall detection
					// only advances during Encode() calls, so if the screen goes idle
					// mid-stall, the counter freezes and recovery never triggers.
					// Proactively check and advance the stall state machine here.
					if enc := s.encoder.Load(); enc != nil {
						if enc.IsPermanentlyStalled() {
							slog.Warn("Encoder stalled during idle, swapping to software",
								"session", s.id, "backend", enc.BackendName())
							s.swapToSoftwareEncoder()
						} else {
							enc.AdvanceStallDetection()
						}
					}
				} else {
					// Scene change: screen was idle and now has activity.
					// Only trigger on the full idle threshold (~3s) — shorter
					// thresholds let micro-pauses repeatedly call
					// SoftResetForActivity, which resets adaptive state and
					// causes visible bitrate pulsing.
					if wasIdle {
						// Force IDR for fast decoder recovery.
						if enc := s.encoder.Load(); enc != nil {
							_ = enc.ForceKeyframe()
						}
						// Temporarily cap bitrate to prevent overwhelming the
						// jitter buffer with a sudden spike from idle → active.
						// The adaptive controller will ramp back up smoothly.
						if s.adaptive != nil {
							s.adaptive.SoftResetForActivity()
						}
					}
					consecutiveSkips = 0
					lastIdleKeyframe = time.Time{} // reset idle keyframe timer
				}
				wasIdle = consecutiveSkips >= idleThreshold
				if elapsed := time.Since(loopStart); elapsed < sleepDur {
					time.Sleep(sleepDur - elapsed)
				}
				continue
			}
		}
		// CPU-only path: if we reach here without GPU, cap for software encoder.
		if enc := s.encoder.Load(); !swCapped && enc != nil && !enc.BackendIsHardware() && s.adaptive != nil {
			swCapped = true
			s.adaptive.CapForSoftwareEncoder()
		}
		s.captureAndSendFrame(frameDuration)
		sleepDur := frameDuration
		if elapsed := time.Since(loopStart); elapsed < sleepDur {
			time.Sleep(sleepDur - elapsed)
		}
	}
}

// captureLoopTicker uses a ticker for non-DXGI capturers (GDI, macOS, Linux).
// Returns the next captureMode when a mode switch is needed.
func (s *Session) captureLoopTicker() captureMode {
	fps := s.getFPS()
	frameDuration := time.Second / time.Duration(fps)
	ticker := time.NewTicker(frameDuration)
	defer ticker.Stop()

	hwChecked := false
	var lastTickerRepaint time.Time
	var lastSecureKeyframe time.Time
	startupWarmupUntil := time.Now().Add(startupFrameWarmupWindow)
	var lastStartupRepaint time.Time
	startupStallDeadlineTicker := time.Now().Add(3 * time.Second)
	startupStallCheckedTicker := false

	// No-video watchdog (see captureLoopDXGI for rationale).
	var wd reattachWatchdog
	const noVideoReattachTimeout = 3 * time.Second
	const reattachCooldown = 5 * time.Second
	// Encoder/sink stalls are handled at the encoder, not by re-attaching;
	// they have their own cooldown and termination budget.
	var lastNonCaptureStall time.Time
	var stallBudget nonCaptureStallBudget

	for {
		select {
		case <-s.done:
			return captureModeStopped
		case <-ticker.C:
			// No-video watchdog: if video has been stalled for >3s, find out
			// which stage stopped (#10880). Only a capture stall re-attaches
			// the desktop / rebuilds the capturer; an encoder stall is handled
			// at the encoder.
			if lastWriteNanos := s.lastVideoWriteUnixNano.Load(); lastWriteNanos != 0 {
				lastWrite := time.Unix(0, lastWriteNanos)
				now := time.Now()
				kind, action := s.noVideoDecision(now, noVideoReattachTimeout)
				if (action == noVideoActionDemoteEncoder || action == noVideoActionLogOnly) &&
					now.Sub(lastNonCaptureStall) > reattachCooldown {
					lastNonCaptureStall = now
					if reason := s.handleNonCaptureStall(kind, action, &stallBudget, lastWriteNanos, now); reason != "" {
						// Same goroutine rationale as the re-attach budget below.
						go rtcguard.Func1("session stop", s.StopWithReason)(reason)
						return captureModeStopped
					}
				}
				if action == noVideoActionReattach &&
					time.Since(wd.lastAttempt) > reattachCooldown {
					if wd.evaluate(s.id, lastWriteNanos) {
						// Spawn StopWithReason() in a goroutine because it waits on the capture goroutine via s.wg — calling inline would deadlock.
						// #5300: same rationale as captureLoopDXGI above.
						s.mu.RLock()
						capturer := s.capturer
						s.mu.RUnlock()
						go rtcguard.Func1("session stop", s.StopWithReason)(noVideoStopReason(capturer, s.displayWake))
						return captureModeStopped
					}
					wd.recordAttempt(lastWriteNanos)
					slog.Warn("Capture watchdog (ticker): no video output, forcing desktop re-attach",
						"session", s.id, "stalledStage", kind.String(),
						"sinceLastWrite", time.Since(lastWrite).Round(time.Millisecond))
					switchThreadToInputDesktop()
					s.mu.RLock()
					capForReattach := s.capturer
					s.mu.RUnlock()
					// Wake the display before the rebuild (#10874).
					s.displayWake.nudge()
					if r, ok := capForReattach.(interface{ ForceReattach() }); ok {
						r.ForceReattach()
						// Rebind the encoder to whatever D3D11 device
						// ForceReattach created. The ticker loop normally
						// runs with GDI on secure desktops, but if the
						// recovery lands on Default the encoder needs the
						// fresh device/context to avoid submitting textures
						// from a released one.
						if tp, hasTP := capForReattach.(TextureProvider); hasTP {
							if enc := s.encoder.Load(); enc != nil {
								enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())
								_ = enc.ForceKeyframe()
							}
						}
					}
				}
			}

			// Monitor switch: close the old capturers and point the encoder at
			// the new one. Before the tight-loop check below, so that a swap
			// never waits behind a change of loop; one that arrives after this
			// line is taken by whichever loop runs next.
			s.takeCapturerSwap()

			// Check for desktop switch (Default ↔ Winlogon) and adjust offsets/keyframe.
			// Also check if the capturer regained DXGI — switch back to tight loop.
			s.handleDesktopSwitch()
			s.mu.RLock()
			currentCap := s.capturer
			s.mu.RUnlock()
			// Force repaints on the secure desktop — static screens need dirty rects.
			// Throttled to once per 500ms to avoid compositor overhead.
			if dsn, ok := currentCap.(DesktopSwitchNotifier); ok && dsn.OnSecureDesktop() {
				if time.Since(lastTickerRepaint) >= 500*time.Millisecond {
					nudgeSecureDesktop()
					forceDesktopRepaint()
					lastTickerRepaint = time.Now()
				}
				if s.shouldForceSecureKeyframe(lastSecureKeyframe) {
					if enc := s.encoder.Load(); enc != nil {
						_ = enc.ForceKeyframe()
					}
					lastSecureKeyframe = time.Now()
				}
			}
			if h, ok := currentCap.(TightLoopHint); ok && h.TightLoop() {
				slog.Info("Capturer supports tight loop again, switching to DXGI loop", "session", s.id)
				// The DXGI loop never collects warm-up results.
				s.abandonHardwareWarmup()
				return captureModeDXGI
			}

			// Don't uncap FPS when on a secure desktop — GDI capture is
			// CPU-heavy and running at 60fps would degrade performance.
			onSecure := false
			if dsn, ok2 := currentCap.(DesktopSwitchNotifier); ok2 {
				onSecure = dsn.OnSecureDesktop()
			}

			// Startup stall guard (ticker loop variant)
			if !startupStallCheckedTicker && time.Now().After(startupStallDeadlineTicker) {
				startupStallCheckedTicker = true
				if s.lastVideoWriteUnixNano.Load() == 0 {
					if enc := s.encoder.Load(); enc != nil && enc.BackendIsHardware() {
						slog.Warn("Startup stall (ticker): no encoder output within 3s, swapping to software",
							"session", s.id, "backend", enc.BackendName())
						s.swapToSoftwareEncoder()
					}
				}
			}

			// Self-heal: if a hardware encoder was demoted to software (e.g.
			// VideoToolbox stalled on a cold 5K first frame), periodically retry
			// hardware so we don't software-encode for the whole session.
			s.maybeRestoreHardwareEncoder(time.Now())

			if s.lastVideoWriteUnixNano.Load() == 0 && time.Now().Before(startupWarmupUntil) && time.Since(lastStartupRepaint) >= startupFrameRepaintEvery {
				nudgeSecureDesktop()
				forceDesktopRepaint()
				lastStartupRepaint = time.Now()
			}
			if enc := s.encoder.Load(); !hwChecked && enc != nil && enc.BackendIsHardware() && !onSecure {
				hwChecked = true
				targetFPS := maxFrameRate
				if fps < targetFPS {
					fps = targetFPS
					s.mu.Lock()
					s.fps = targetFPS
					s.mu.Unlock()
					enc.SetFPS(targetFPS)
					frameDuration = time.Second / time.Duration(fps)
					ticker.Reset(frameDuration)
					slog.Info("Uncapped FPS for hardware encoder",
						"session", s.id, "fps", fps)
				}
			}

			newFPS := s.getFPS()
			if onSecure {
				newFPS = clampSecureDesktopFPS(newFPS)
			}
			if newFPS != fps {
				fps = newFPS
				frameDuration = time.Second / time.Duration(fps)
				ticker.Reset(frameDuration)
				if enc := s.encoder.Load(); enc != nil {
					if err := enc.SetFPS(fps); err != nil {
						slog.Debug("Failed to apply dynamic FPS to encoder", "session", s.id, "fps", fps, "error", err.Error())
					}
				}
			}
			// A pending one-shot screenshot takes this tick's capture (#12624).
			if s.serveScreenshotRequest() {
				continue
			}
			s.captureAndSendFrame(frameDuration)
		}
	}
}

// captureAndSendFrame captures, encodes H264, and sends via WebRTC
func (s *Session) captureAndSendFrame(frameDuration time.Duration) {
	s.mu.RLock()
	if !s.isActive {
		s.mu.RUnlock()
		return
	}
	cap := s.capturer
	s.mu.RUnlock()

	enc := s.encoder.Load()
	if enc == nil {
		slog.Warn("captureAndSendFrame: encoder is nil, skipping", "session", s.id)
		return
	}

	// GPU-only encoders (AMF, NVENC) cannot accept CPU pixel data via
	// Encode(). If we've reached the CPU path, the GPU/DXGI pipeline is
	// not available — swap to a CPU-capable software encoder (OpenH264)
	// immediately. Without this, the CPU path would call enc.Encode()
	// which errors every frame until the 5-strike swapToSoftwareEncoder
	// threshold fires.
	if enc.IsGPUOnly() {
		slog.Info("GPU-only encoder reached CPU path, swapping to software",
			"session", s.id, "backend", enc.BackendName())
		s.swapToSoftwareEncoder()
		return
	}

	// Does the viewer need a picture, changed or not?
	fresh := s.wantFreshFrame(enc)

	// 1. Capture screen
	t0 := time.Now()
	img, err := cap.Capture()
	if err != nil {
		slog.Warn("Screen capture error (CPU path)", "session", s.id, "error", err.Error())
		return
	}
	delivered := img != nil
	if !s.keepsDesktop(enc) {
		captureImagePool.Put(img)
		s.metrics.RecordSkip()
		return
	}
	s.replaceScreenshotFrame(delivered)
	if !delivered && fresh {
		img = s.unchangedPicture(cap)
	}
	if img == nil {
		// DXGI: no new frame available (AccumulatedFrames==0)
		if !s.catchUpIdleEncoder(enc, frameDuration) {
			resent := s.maybeResendCachedFrameOnSecureDesktop(cap, frameDuration)
			if !resent {
				s.maybeResendCachedFrameOnIdle(frameDuration)
			}
		}
		s.metrics.RecordSkip()
		return
	}
	if delivered {
		s.metrics.RecordCapture(time.Since(t0))
		// Capture-alive signal for the no-video watchdog: the capturer delivered a
		// frame, whatever the differ and encoder do with it next.
		s.lastCaptureUnixNano.Store(time.Now().UnixNano())
	}

	s.frameIdx++
	if enableFramePixelDiagnostics && (s.frameIdx <= 5 || s.frameIdx%300 == 0) {
		nonBlack := 0
		totalPx := len(img.Pix) / 4
		for i := 0; i < len(img.Pix); i += 4 {
			if img.Pix[i] != 0 || img.Pix[i+1] != 0 || img.Pix[i+2] != 0 {
				nonBlack++
			}
		}
		slog.Debug("BGRA content check (CPU path)",
			"frame", s.frameIdx,
			"nonBlackPixels", nonBlack,
			"totalPixels", totalPx,
			"pixLen", len(img.Pix),
			"imgW", img.Rect.Dx(),
			"imgH", img.Rect.Dy(),
		)
	}

	// Keep the encoder's expected byte order in sync with the capturer.
	desiredPF := PixelFormatRGBA
	if bgraCap, ok := cap.(BGRAProvider); ok && bgraCap.IsBGRA() {
		desiredPF = PixelFormatBGRA
	}
	if desiredPF != s.encoderPF {
		enc.SetPixelFormat(desiredPF)
		s.encoderPF = desiredPF
	}

	// DXGI capturers already skip unchanged frames (Capture() returns nil,nil).
	dxgiActive := false
	if h, ok := cap.(TightLoopHint); ok && h.TightLoop() {
		dxgiActive = true
	}
	onSecure := false
	if dsn, ok := cap.(DesktopSwitchNotifier); ok {
		onSecure = dsn.OnSecureDesktop()
	}

	// 2. Frame differencing — skip if unchanged.
	// DXGI capturers already filter via AccumulatedFrames in Capture(),
	// so we only need CRC32 for non-DXGI capturers.
	// On secure desktop, avoid CRC skipping so the encoder keeps receiving
	// frames even when UI is static; otherwise video can appear "stuck" until
	// the next input event changes pixels.
	changed := delivered && !s.fresh.fromRepaint(time.Now())
	if dxgiActive && delivered {
		s.fresh.refine = 0 // a new picture, whatever brought it
	}
	if !dxgiActive && !onSecure {
		changed = s.differ.HasChanged(img.Pix)
		// An unchanged picture whose input offset is stale still has to reach
		// followFrameGeometry (#15082), and so does one the viewer asked for.
		if !changed && !fresh && !s.fallbackOffsetStale(cap) {
			captureImagePool.Put(img)
			// Static screen: bump the capture-alive heartbeat so the no-video
			// watchdog does not kill a healthy idle session. Linux/X11 has no
			// damage events, so a genuinely static desktop produces byte-identical
			// frames indefinitely. Mirrors the DXGI "no new frame" path above.
			// maybeResendCachedFrameOnIdle only bumps when the last write is older
			// than staticDesktopResendInterval, so it can't mask a dead capture.
			if !s.catchUpIdleEncoder(enc, frameDuration) {
				resent := s.maybeResendCachedFrameOnSecureDesktop(cap, frameDuration)
				if !resent {
					s.maybeResendCachedFrameOnIdle(frameDuration)
				}
			}
			s.metrics.RecordSkip()
			return
		}
	}

	if changed {
		s.noteScreenChanged()
	}

	// A frame of another size than the stream is a resolution change (#11754):
	// resize the encoder (and run the geometry transition) before encoding,
	// never hand the encoder a frame it is not configured for.
	if !s.followFrameGeometry(cap, enc, img.Rect.Dx(), img.Rect.Dy()) {
		s.retireFrame(cap, img, dxgiActive)
		s.metrics.RecordDrop()
		// The differ recorded this frame as sent. Forget it, or a static
		// screen never offers the frame again once the resize can be retried.
		s.differ.Reset()
		return
	}

	// 3. Cursor compositing — skip for DXGI since the viewer renders its own cursor.
	// This saves a full-frame read+write pass at high resolutions.
	if !dxgiActive && desiredPF == PixelFormatRGBA {
		origin, _ := gdiFallbackOrigin(cap)
		s.cursor.CompositeCursor(img, origin)
	}

	// 4. Encode to H264 via MFT (RGBA→NV12→H264 internally)
	t1 := time.Now()
	h264Data, err := enc.Encode(img.Pix)
	encodeTime := time.Since(t1)
	s.retireFrame(cap, img, dxgiActive)

	if err != nil {
		s.cpuEncodeErrors++
		slog.Warn("H264 encode error", "session", s.id, "error", err.Error(),
			"consecutive", s.cpuEncodeErrors)
		if s.cpuEncodeErrors >= 5 && enc.BackendName() != "openh264" {
			s.swapToSoftwareEncoder()
		}
		return
	}
	s.cpuEncodeErrors = 0

	if h264Data == nil {
		// MFT is buffering, no output yet. Check if the encoder is permanently
		// stalled (multiple flush cycles with no output) and swap to software.
		if enc.IsPermanentlyStalled() {
			slog.Warn("Encoder permanently stalled, swapping to software",
				"session", s.id, "backend", enc.BackendName())
			s.swapToSoftwareEncoder()
		}
		return
	}

	s.deliverEncodedFrame(enc, h264Data, encodeTime, frameDuration)
}

// deliverEncodedFrame records and sends one CPU-path encoder output: the
// encoder-output signal, metrics, the oversized P-frame guard, the WebRTC
// write and the cached-frame copy. It reports whether the sample was written.
func (s *Session) deliverEncodedFrame(enc *VideoEncoder, h264Data []byte, encodeTime, frameDuration time.Duration) bool {
	s.lastEncodeOutputUnixNano.Store(time.Now().UnixNano())
	if !s.hwRestore.hardwareProducedOutput && enc.BackendIsHardware() {
		s.hwRestore.noteHardwareOutput()
	}
	s.metrics.RecordEncode(encodeTime, len(h264Data))
	s.metrics.RecordConvert(enc.LastConvertDuration())

	// The monitor was switched since this frame was captured. The keyframe after
	// the swap does not refer to it.
	if s.capturerSwapped.Load() {
		s.metrics.RecordDrop()
		return false
	}

	// Drop oversized P-frames (MFT keyframe bursts) — same guard as GPU path.
	// Never drop IDR keyframes: the decoder MUST receive them or all subsequent
	// P-frames decode against a stale reference, causing persistent corruption.
	if s.frameIdx > 5 && len(h264Data) > maxFrameSizeBytes && !h264ContainsIDR(h264Data) {
		slog.Debug("Dropping oversized P-frame (CPU path)",
			"session", s.id, "bytes", len(h264Data), "maxBytes", maxFrameSizeBytes)
		s.metrics.RecordDrop()
		// Force a keyframe so the encoder produces a fresh IDR for decoder recovery.
		_ = enc.ForceKeyframe()
		return false
	}

	// 5. Write as pion media.Sample
	sample := media.Sample{
		Data:     h264Data,
		Duration: s.sampleDuration(frameDuration),
	}
	if err := s.videoTrack.WriteSample(sample); err != nil {
		slog.Debug("Failed to write H264 sample", "session", s.id, "error", err.Error())
		s.metrics.RecordDrop()
		return false
	}

	s.cacheEncodedFrame(h264Data)
	s.noteVideoWrite()
	s.noteSampleWrite()
	s.noteFreshFrameWritten(h264Data)
	s.metrics.RecordSend(len(h264Data))
	return true
}

// catchUpIdleEncoder runs on a capture iteration that had no new frame. An
// encoder that holds input frames (#11622) re-submits its last frame while the
// newest screen change is still inside it, and the output that comes out is
// sent like any other frame. Encoders that do not hold frames return nothing,
// so this is a no-op for them. It reports whether a frame was sent.
func (s *Session) catchUpIdleEncoder(enc *VideoEncoder, frameDuration time.Duration) bool {
	if f := &s.fresh; (f.keyframe || f.picture) && !onOrdinaryDesktop() {
		// Like the kept picture, see unchangedPicture. Once for each request:
		// it makes the encoder start a new stream.
		if !f.encoderDropped {
			f.encoderDropped = true
			enc.DropOldPictures()
		}
		return false
	}
	t0 := time.Now()
	h264Data, err := enc.CatchUpIdle()
	if err != nil {
		slog.Debug("Idle encoder catch-up failed", "session", s.id, "error", err.Error())
		return false
	}
	if h264Data == nil {
		return false
	}
	return s.deliverEncodedFrame(enc, h264Data, time.Since(t0), frameDuration)
}

// captureAndSendFrameGPU captures a GPU texture and encodes via the zero-copy pipeline.
// Returns handled=true if the GPU path handled this iteration (captured, encoded, or skipped),
// disableGPU=true if the caller should stop trying the GPU path for this session,
// and sent=true if a frame was actually encoded and sent to the viewer.
func (s *Session) captureAndSendFrameGPU(tp TextureProvider, frameDuration time.Duration) (handled bool, disableGPU bool, sent bool) {
	s.mu.RLock()
	if !s.isActive {
		s.mu.RUnlock()
		return true, false, false
	}
	s.mu.RUnlock()

	enc := s.encoder.Load()
	if enc == nil {
		slog.Warn("captureAndSendFrameGPU: encoder is nil, skipping", "session", s.id)
		return false, false, false // handled=false so CPU path can be tried
	}

	// The kept picture and the refinement belong to the CPU path: a texture is
	// not kept.
	s.dropKeptFrame()
	s.fresh.refine = 0
	fresh := s.wantFreshFrame(enc)
	t0 := time.Now()
	texture, err := tp.CaptureTexture()
	if err != nil {
		slog.Warn("GPU capture error", "session", s.id, "error", err.Error())
		return false, true, false
	}
	if texture != 0 {
		defer tp.ReleaseTexture()
	}
	if !s.keepsDesktop(enc) {
		s.metrics.RecordSkip()
		return true, false, false
	}
	s.replaceScreenshotFrame(texture != 0)
	if texture == 0 {
		// A frame pushed out by the idle catch-up is still an idle iteration
		// (sent=false), so it does not reset the loop's idle tracking.
		if !s.catchUpIdleEncoder(enc, frameDuration) {
			s.mu.RLock()
			cap := s.capturer
			s.mu.RUnlock()
			_ = s.maybeResendCachedFrameOnSecureDesktop(cap, frameDuration)
			if fresh {
				s.repaintForFreshFrame()
			}
		}
		s.metrics.RecordSkip()
		return true, false, false
	}
	s.metrics.RecordCapture(time.Since(t0))
	if !s.fresh.fromRepaint(time.Now()) {
		s.noteScreenChanged()
	}

	t1 := time.Now()
	h264Data, err := enc.EncodeTexture(texture)
	encodeTime := time.Since(t1)

	if err != nil {
		s.gpuEncodeErrors++
		slog.Warn("GPU encode error", "session", s.id, "error", err.Error(),
			"consecutive", s.gpuEncodeErrors)
		// Allow up to 3 retries for MFT warm-up after monitor switch.
		// First frame often fails because the hardware MFT needs a warm-up cycle.
		if s.gpuEncodeErrors >= 3 {
			// Force a repaint so the CPU fallback has dirty rects to capture.
			forceDesktopRepaint()
			return true, true, false // permanently disable GPU
		}
		// Force repaint so next CaptureTexture has something to work with.
		forceDesktopRepaint()
		return true, false, false // retry next frame
	}
	s.gpuEncodeErrors = 0
	if h264Data == nil {
		if enc.IsPermanentlyStalled() {
			slog.Warn("Encoder permanently stalled (GPU path), swapping to software",
				"session", s.id, "backend", enc.BackendName())
			s.swapToSoftwareEncoder()
			return true, true, false // disable GPU path
		}
		return true, false, false
	}

	if !s.hwRestore.hardwareProducedOutput && enc.BackendIsHardware() {
		s.hwRestore.noteHardwareOutput()
	}
	s.metrics.RecordEncode(encodeTime, len(h264Data))
	// Zero-copy: no CPU colour conversion on this path. Reset so convertMs
	// doesn't carry a stale value from an earlier CPU frame in the same session.
	s.metrics.RecordConvert(0)

	s.frameIdx++
	// Log the first 5 frames sent (catches monitor switch + encoder re-init)
	// and a heartbeat every 150 frames (~5s at 30fps) so we can see whether
	// frames are still flowing past the initial burst when diagnosing stalls.
	// Info-level; flip `desktop_debug: true` in agent.yaml to ship.
	if s.frameIdx <= 5 || s.frameIdx%150 == 0 {
		slog.Info("H264 frame sent",
			"session", s.id,
			"frameIdx", s.frameIdx,
			"bytes", len(h264Data),
			"encodeMs", encodeTime.Milliseconds(),
			"nalus", describeH264NALUs(h264Data),
		)
	}

	// Drop oversized P-frames (MFT keyframe bursts can be 2-4x the bitrate target).
	// The encoder will produce a smaller P-frame on the next capture cycle.
	// Skip the check for the first 5 frames to allow initial keyframes through.
	// Never drop IDR keyframes — without them the decoder accumulates corruption.
	if s.frameIdx > 5 && len(h264Data) > maxFrameSizeBytes && !h264ContainsIDR(h264Data) {
		slog.Warn("Dropping oversized P-frame to prevent jitter burst",
			"session", s.id, "bytes", len(h264Data), "maxBytes", maxFrameSizeBytes)
		s.metrics.RecordDrop()
		// Force a keyframe so the encoder produces a fresh IDR for decoder recovery.
		_ = enc.ForceKeyframe()
		return true, false, false
	}

	if s.capturerSwapped.Load() { // as in deliverEncodedFrame
		s.metrics.RecordDrop()
		return true, false, false
	}

	sample := media.Sample{
		Data:     h264Data,
		Duration: s.sampleDuration(frameDuration),
	}
	if err := s.videoTrack.WriteSample(sample); err != nil {
		slog.Warn("Failed to write H264 sample (GPU)", "session", s.id, "error", err.Error())
		s.metrics.RecordDrop()
		return true, false, false
	}

	s.cacheEncodedFrame(h264Data)
	s.noteVideoWrite()
	s.noteSampleWrite()
	s.noteFreshFrameWritten(h264Data)
	s.metrics.RecordSend(len(h264Data))
	return true, false, true
}

// handleDesktopSwitch checks if the capturer detected a desktop transition
// (Default ↔ Winlogon/Screen-saver) and adjusts cursor/input offsets and
// forces a keyframe for fast viewer recovery.
func (s *Session) handleDesktopSwitch() {
	s.mu.RLock()
	cap := s.capturer
	s.mu.RUnlock()

	dsn, ok := cap.(DesktopSwitchNotifier)
	if !ok || !dsn.ConsumeDesktopSwitch() {
		return
	}

	// What was kept shows the desktop that was just left.
	s.dropKeptFrame()
	s.clearCachedEncodedFrame()
	s.noteScreenChanged()

	s.geometryMu.Lock()
	defer s.geometryMu.Unlock()

	// Key-ups for anything held would land on the other desktop, and the
	// input offset is about to change: a geometry transition. (W2b)
	s.resetInputGeometry("desktop_switch")
	// DXGI re-read the display mode when it reinitialised for this switch; a
	// resolution change arrives here too (#11754). Record the size so the
	// capture path does not run a second transition for it; the encoder is
	// resized on the next frame.
	resized := s.adoptCaptureBounds(cap)

	if dsn.OnSecureDesktop() {
		// Secure desktop is always at origin — reset offsets
		slog.Info("Desktop switch: entering secure desktop, resetting offsets", "session", s.id)
		s.inputHandler.SetDisplayOffset(0, 0)
		s.cursorOffsetX.Store(0)
		s.cursorOffsetY.Store(0)
		if resized {
			s.announceMonitor(geometryReasonResolutionChange)
		} else {
			s.announceCurrentMonitor()
		}
		// Prime secure desktop rendering: some credential/UAC surfaces do not
		// fully paint until they observe input + invalidation.
		for i := 0; i < 3; i++ {
			nudgeSecureDesktop()
			forceDesktopRepaint()
			if i < 2 {
				time.Sleep(30 * time.Millisecond)
			}
		}
	} else {
		// Returning to normal desktop — restore monitor offsets
		slog.Info("Desktop switch: returning to default desktop, restoring offsets", "session", s.id)
		s.applyInputOffset(cap, s.currentDisplayIndex())
		if resized {
			s.announceMonitor(geometryReasonResolutionChange)
		} else {
			s.announceCurrentMonitor()
		}
		// Force repaint so DXGI gets dirty rects for the first frame after
		// reinitializing Desktop Duplication on the Default desktop.
		forceDesktopRepaint()
		// If the session started on a secure desktop, the encoder is a
		// software fallback (OpenH264). Now that we're on the Default
		// desktop with a working DXGI TextureProvider, try to swap back
		// to a hardware encoder so the user gets full AMF/NVENC quality.
		tp, hasTP := cap.(TextureProvider)
		if hasTP {
			if enc := s.encoder.Load(); enc != nil && !enc.BackendIsHardware() {
				s.restoreHardwareEncoder(tp)
			}
		}
		// CRITICAL: DXGI reinit creates a new D3D11 device. The encoder's MFT
		// and GPU converter hold the OLD device/context pointers. Without this
		// update, the GPU encode path produces no frames after ~2-3 cycles.
		if enc := s.encoder.Load(); enc != nil {
			if hasTP {
				enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())
				slog.Info("Updated encoder D3D11 device after desktop switch", "session", s.id)
			}
		}
	}

	// Force keyframe so the viewer shows the new desktop content immediately
	if enc := s.encoder.Load(); enc != nil {
		// Drop any stale pre-switch frames, compressed or kept to be encoded
		// again, so the next delivered frame reflects the new desktop
		// (Default <-> Winlogon) immediately.
		enc.DropOldPictures()
		_ = enc.ForceKeyframe()
	}
}

// applyDisplayOffset queries the monitor list and sets the input handler's
// coordinate offset so viewer-relative (0,0) maps to the captured monitor's
// top-left corner in virtual screen space. Also stores the offset atomically
// for cursorStreamLoop to convert absolute cursor coords to display-relative.
func applyDisplayOffset(handler InputHandler, displayIndex int, cursorOffX, cursorOffY *atomic.Int32) {
	monitors, err := ListMonitors()
	if err != nil {
		slog.Warn("applyDisplayOffset: ListMonitors failed", "error", err.Error())
		handler.SetDisplayOffset(0, 0)
		cursorOffX.Store(0)
		cursorOffY.Store(0)
		return
	}
	for _, m := range monitors {
		slog.Info("applyDisplayOffset: monitor",
			"index", m.Index, "name", m.Name,
			"x", m.X, "y", m.Y, "w", m.Width, "h", m.Height,
			"primary", m.IsPrimary)
	}
	for _, m := range monitors {
		if m.Index == displayIndex {
			slog.Info("applyDisplayOffset: selected",
				"display", displayIndex, "offsetX", m.X, "offsetY", m.Y,
				"dpiMode", processDPIMode, "dpiSource", processDPISource)
			// Warn (not Info) so it reaches Agent Logs at the default shipping
			// level: the init-time warning in dpi_windows.go runs before the
			// helper's logger exists and is lost.
			if dpiModeMisplacesInput(processDPIMode) {
				slog.Warn("remote desktop process is not per-monitor DPI aware; clicks will be misplaced on mixed-scale monitors",
					"dpiMode", processDPIMode, "dpiSource", processDPISource, "monitors", len(monitors))
			}
			handler.SetDisplayOffset(m.X, m.Y)
			cursorOffX.Store(int32(m.X))
			cursorOffY.Store(int32(m.Y))
			return
		}
	}
	slog.Warn("applyDisplayOffset: display not found, using 0,0", "display", displayIndex)
	handler.SetDisplayOffset(0, 0)
	cursorOffX.Store(0)
	cursorOffY.Store(0)
}

// atomicEncoderSwap performs a clean encoder replacement in one atomic sequence.
// Clears stale cached frames, swaps the pointer, updates the adaptive controller,
// resets error counters, and closes the old encoder. Must be called from the
// capture goroutine.
func (s *Session) atomicEncoderSwap(newEnc *VideoEncoder) {
	s.clearCachedEncodedFrame()
	oldEnc := s.encoder.Swap(newEnc)
	if s.adaptive != nil {
		s.adaptive.SetEncoder(newEnc)
	}
	s.cpuEncodeErrors = 0
	if oldEnc != nil {
		oldEnc.Close()
	}
}

// restoreHardwareEncoder swaps from a software encoder (OpenH264) back to
// a hardware encoder (AMF/NVENC/MFT). Called from handleDesktopSwitch when
// the session transitions from a secure desktop (Winlogon/Screen-saver) back
// to the Default desktop — the moment the user logs in. Only succeeds if
// the factory returns an actual hardware backend; if hardware is unavailable
// the current software encoder is kept unchanged.
//
// Must be called from the capture loop goroutine (same goroutine as
// swapToSoftwareEncoder). The caller must already have verified the
// capturer implements TextureProvider.
func (s *Session) restoreHardwareEncoder(tp TextureProvider) {
	cur := s.encoder.Load()
	if cur == nil || cur.BackendIsHardware() {
		return
	}

	var w, h int
	if c := s.capturer; c != nil {
		if bw, bh, err := c.GetScreenBounds(); err == nil {
			w, h = bw, bh
		}
	}
	if w == 0 || h == 0 {
		return
	}

	fps := s.getFPS()
	if fps <= 0 {
		fps = 30
	}
	newEnc, err := NewVideoEncoder(EncoderConfig{
		Codec:          CodecH264,
		Quality:        QualityAuto,
		Bitrate:        2_500_000,
		FPS:            fps,
		PreferHardware: true,
		GPUVendor:      s.gpuVendor,
	})
	if err != nil {
		slog.Info("restoreHardwareEncoder: factory failed, keeping software",
			"session", s.id, "error", err.Error())
		return
	}
	if newEnc.BackendIsPlaceholder() || !newEnc.BackendIsHardware() {
		// No hardware backend available on this machine — keep software.
		newEnc.Close()
		return
	}

	if err := newEnc.SetDimensions(w, h); err != nil {
		slog.Warn("restoreHardwareEncoder: SetDimensions failed, keeping software",
			"session", s.id, "error", err.Error())
		newEnc.Close()
		return
	}
	newEnc.SetPixelFormat(s.encoderPF)
	// Bind the fresh D3D11 device from the DXGI TextureProvider so
	// EncodeTexture has a valid context on the first frame.
	newEnc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context())

	s.atomicEncoderSwap(newEnc)
	s.cpuEncodeErrors = 0
	s.gpuEncodeErrors = 0

	// Rebind the adaptive controller to the new encoder and lift the
	// software bitrate cap — hardware can sustain much higher rates.
	// Mirror the resolution-based ceiling used in StartSession.
	if s.adaptive != nil {
		s.adaptive.SetEncoder(newEnc)
		s.adaptive.SetMaxBitrate(resolutionBitrateCeiling(w, h))
	}

	slog.Info("Restored hardware encoder after desktop transition",
		"session", s.id,
		"backend", newEnc.BackendName(),
		"dimensions", fmt.Sprintf("%dx%d", w, h))
}

// newSoftwareSwapCandidate builds swapToSoftwareEncoder's replacement
// encoder; a var so tests can stand in a placeholder (OpenH264 missing).
var newSoftwareSwapCandidate = NewVideoEncoder

// discardSwapCandidate closes a software-swap candidate encoder that will not
// be installed. A Close failure cannot change the outcome (the current encoder
// stays), so it is logged rather than returned.
func (s *Session) discardSwapCandidate(enc *VideoEncoder) {
	if err := enc.Close(); err != nil {
		slog.Warn("Failed to close discarded software encoder candidate",
			"session", s.id, "backend", enc.BackendName(), "error", err.Error())
	}
}

// softwareSwapRetryBackoff is how long swapToSoftwareEncoder waits after
// finding no usable software encoder before it builds another candidate.
const softwareSwapRetryBackoff = 30 * time.Second

// backOffSoftwareSwap records that no usable software encoder exists right
// now: it logs the cause once and suppresses swap attempts for the backoff.
func (s *Session) backOffSoftwareSwap(cur *VideoEncoder, reason error) {
	s.softwareSwapRetryAt.Store(time.Now().Add(softwareSwapRetryBackoff).UnixNano())
	slog.Error("No software encoder to swap to; keeping the current encoder",
		"session", s.id, "backend", cur.BackendName(),
		"retryIn", softwareSwapRetryBackoff, "error", reason.Error())
}

// swapToSoftwareEncoder replaces the current hardware encoder with a software
// encoder (OpenH264) mid-session. Called when the hardware encoder stalls
// (e.g., VideoToolbox on older Intel Macs).
// Must be called from the capture loop goroutine.
func (s *Session) swapToSoftwareEncoder() {
	enc := s.encoder.Load()
	if enc == nil {
		return
	}
	// A recent attempt found no usable software encoder. The stall checks call
	// this on every frame, so back off instead of rebuilding one per frame.
	if retryAt := s.softwareSwapRetryAt.Load(); retryAt != 0 && time.Now().UnixNano() < retryAt {
		return
	}
	fromHardware := enc.BackendIsHardware()
	slog.Warn("Hardware encoder stalling, swapping to software encoder",
		"session", s.id, "backend", enc.BackendName(),
		"fromHardware", fromHardware,
		"consecutiveErrors", s.cpuEncodeErrors)

	// Get current dimensions from capturer
	var w, h int
	if cap := s.capturer; cap != nil {
		var err error
		w, h, err = cap.GetScreenBounds()
		if err != nil {
			slog.Warn("GetScreenBounds failed during encoder swap",
				"session", s.id, "error", err.Error())
		}
	}

	// Use session's current FPS; cap bitrate for software encoder
	fps := s.getFPS()
	if fps <= 0 {
		fps = 30
	}
	newEnc, err := newSoftwareSwapCandidate(EncoderConfig{
		Codec:          CodecH264,
		Quality:        QualityAuto,
		Bitrate:        2_500_000,
		FPS:            fps,
		PreferHardware: false, // force software
	})
	if err != nil {
		slog.Error("Failed to create software encoder fallback",
			"session", s.id, "error", err.Error())
		return
	}

	// OpenH264 is unavailable: try the placeholder fallback (Windows: Microsoft's
	// software H264 MFT first, since PreferHardware is false — #11392).
	usedPlaceholderFallback := false
	if newEnc.BackendIsPlaceholder() {
		if err := newEnc.ReplacePlaceholderBackend(); err != nil {
			s.discardSwapCandidate(newEnc)
			s.backOffSoftwareSwap(enc, err)
			return
		}
		usedPlaceholderFallback = true
	}

	if w > 0 && h > 0 {
		if err := newEnc.SetDimensions(w, h); err != nil {
			slog.Error("Failed to set dimensions on software encoder",
				"session", s.id, "error", err.Error())
			s.discardSwapCandidate(newEnc)
			return
		}
	}

	if usedPlaceholderFallback {
		// The fallback activates in SetDimensions (only logging a failure). Its
		// last resort is a hardware MFT, which may be the encoder that just
		// stalled, and a software MFT replacing a stalled software MFT gains
		// nothing — keep the current encoder in all three cases.
		reason := newEnc.FallbackActivationError()
		if reason == nil && newEnc.BackendIsHardware() {
			reason = fmt.Errorf("%w: %s; the fallback found only a hardware encoder (%s)",
				ErrNoH264Encoder, openH264Cause(), newEnc.BackendName())
		}
		if reason == nil && newEnc.BackendName() == enc.BackendName() {
			reason = fmt.Errorf("%w: %s; the fallback is the same encoder as the stalled one (%s)",
				ErrNoH264Encoder, openH264Cause(), newEnc.BackendName())
		}
		if reason != nil {
			s.discardSwapCandidate(newEnc)
			s.backOffSoftwareSwap(enc, reason)
			return
		}
	}

	// Set pixel format to match capturer
	newEnc.SetPixelFormat(s.encoderPF)

	s.atomicEncoderSwap(newEnc)

	// Cap ABR for software encoder
	if s.adaptive != nil {
		s.adaptive.CapForSoftwareEncoder()
	}

	// If we demoted a real hardware encoder (e.g. VideoToolbox stalled on a cold
	// 5K first frame), arm the self-heal so the capture loop periodically retries
	// hardware instead of software-encoding for the rest of the session. The
	// Windows desktop-switch path has its own restoreHardwareEncoder trigger, so
	// only arm here for the CPU capture path that lacks one.
	if fromHardware {
		s.hwRestore.onDemotedFromHardware(time.Now())
	}

	slog.Info("Swapped to software encoder",
		"session", s.id,
		"backend", newEnc.BackendName(),
		"fromHardware", fromHardware,
		"dimensions", fmt.Sprintf("%dx%d", w, h))
}
