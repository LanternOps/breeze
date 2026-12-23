package desktop

import (
	"bytes"
	"fmt"
	"image"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/rtcp"
)

// A browser that gets no frame for about 3 s sends a PLI by itself. These tests
// send such PLIs through the RTCP side of a session (freshRig).

const idlePLI = 3800 * ms

func (r *freshRig) pli(l *pliLimiter) {
	r.s.answerPictureLoss([]rtcp.Packet{&rtcp.PictureLossIndication{}}, l)
}

func (r *freshRig) setEnc(f func(e *fakeH264)) { r.enc.mu.Lock(); f(r.enc); r.enc.mu.Unlock() }

func (r *freshRig) bitrate(n int) {
	if err := r.s.encoder.Load().SetBitrate(n); err != nil {
		r.t.Error(err)
	}
}

func (r *freshRig) countRepaints() (n int) { r.screen.set(func() { n = r.repaints }); return n }

func pictures(f []sentFrame, px byte) (n int) {
	for _, x := range f {
		if x.px == px {
			n++
		}
	}
	return n
}

func TestStillScreenStaysQuietUnderIdlePLIs(t *testing.T) {
	for _, tc := range []struct {
		name      string
		bitrate   int
		noRepaint bool
	}{{"plain", 500_000, false}, {"with refinement", 2_500_000, false}, {"repaint brings nothing", 500_000, true}} {
		t.Run(tc.name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.bitrate(tc.bitrate)
				r.start()
				r.screen.set(func() { r.screen.noRepaint = tc.noRepaint; r.repaints = 0 })
				var l pliLimiter
				from := time.Now()
				for time.Since(from) < 10*time.Minute {
					r.pli(&l)
					time.Sleep(idlePLI)
					// The viewer's timer starts again with each frame it gets.
					for quiet := time.Duration(0); quiet < idlePLI && tc.bitrate >= refineMinBitrate && time.Since(from) < 10*time.Minute; {
						quiet = time.Since(time.Unix(0, r.s.lastSampleNanos.Load()))
						time.Sleep(max(idlePLI-quiet, 0))
					}
				}
				got := r.sink.take()
				wantKeys, wantMax := 1, 1
				if tc.bitrate >= refineMinBitrate {
					wantMax += refineCount
				}
				if tc.noRepaint && r.kind.gpu {
					wantKeys = 0
				}
				if keyframes(got) != wantKeys || len(got) > wantMax {
					t.Errorf("%d keyframes, %d frames in ten minutes, want %d and at most %d", keyframes(got), len(got), wantKeys, wantMax)
				}
				if len(got) > 0 && got[len(got)-1].at.Sub(from) > 3*time.Second {
					t.Errorf("last frame after %v", got[len(got)-1].at.Sub(from))
				}
				if n := r.countRepaints(); n > 5 {
					t.Errorf("%d repaints in ten minutes, want one series at most", n)
				}
				r.setEnc(func(e *fakeH264) {
					if e.key && !tc.noRepaint {
						t.Error("an ignored PLI marked a keyframe")
					}
				})
				r.stop()
			})
		})
	}
}

// 30 s between two answers to the browser's idle timer, whatever changes.
func TestIdlePLIsWithAChangeEveryFourSeconds(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		var l pliLimiter
		const changes = 150 // ten minutes
		for i := range changes {
			r.screen.draw(byte(2 + i%2))
			time.Sleep(idlePLI)
			r.pli(&l)
			time.Sleep(4*time.Second - idlePLI)
		}
		got := r.sink.take()
		var answers []time.Time
		for i := 1; i < len(got); i++ {
			if got[i].px == got[i-1].px {
				answers = append(answers, got[i].at)
			}
		}
		if n := len(answers); n < 15 || n > 20 {
			t.Errorf("%d answers in ten minutes, want at most 20 and more than a few", n)
		}
		for i := 1; i < len(answers); i++ {
			if d := answers[i].Sub(answers[i-1]); d < 29900*ms {
				t.Errorf("answers %v apart", d)
			}
		}
		r.stop()
	})
}

// useUpIdleAnswer leaves the session in a still period whose one answer is given.
func (r *freshRig) useUpIdleAnswer(l *pliLimiter) {
	r.pli(l)
	time.Sleep(5 * time.Second)
	if got := r.sink.take(); keyframes(got) != 1 {
		r.t.Errorf("first idle PLI sent %v", got)
	}
	r.pli(l)
	time.Sleep(5 * time.Second)
	if got := r.sink.take(); len(got) != 0 {
		r.t.Errorf("second idle PLI sent %v", got)
	}
}

func TestWhatIsStillAnsweredInAStillPeriod(t *testing.T) {
	for name, tc := range map[string]struct {
		do   func(r *freshRig, l *pliLimiter)
		want int // keyframes of the current picture
	}{
		"a loss 200 ms after a frame": {func(r *freshRig, l *pliLimiter) {
			r.screen.draw(2)
			time.Sleep(200 * ms)
			r.sink.take()
			r.pli(l)
			time.Sleep(200 * ms)
		}, 1},
		"request_keyframe": {func(r *freshRig, _ *pliLimiter) {
			r.request()
			time.Sleep(5 * time.Second)
		}, 1},
		"the last frame is lost in an outage of 6 s": {func(r *freshRig, l *pliLimiter) {
			time.Sleep(30 * time.Second)
			r.screen.draw(2)
			time.Sleep(6 * time.Second)
			r.sink.take()
			r.pli(l)
			time.Sleep(200 * ms)
		}, 1},
		"a monitor switch starts anew": {func(r *freshRig, l *pliLimiter) {
			time.Sleep(30 * time.Second)
			r.screen = r.switchTo(r.kind, 3, 16, 16)
			time.Sleep(10 * time.Second)
			r.sink.take()
			r.pli(l)
			time.Sleep(5 * time.Second)
		}, 1},
		"an answer does not end the still period": {func(r *freshRig, l *pliLimiter) {
			time.Sleep(30 * time.Second)
			r.request()
			time.Sleep(5 * time.Second)
			r.sink.take()
			r.pli(l)
			time.Sleep(5 * time.Second)
		}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				var l pliLimiter
				r.useUpIdleAnswer(&l)
				tc.do(r, &l)
				got := r.sink.take()
				var px byte
				r.screen.set(func() { px = r.screen.px })
				if len(got) != tc.want || keyframes(got) != tc.want || pictures(got, px) != tc.want {
					t.Errorf("frames = %v, want %d keyframes of picture %d", got, tc.want, px)
				}
				r.stop()
			})
		})
	}
}

// switchingScreen is a DXGI capturer on a desktop that can change.
type switchingScreen struct {
	fakeDXGI
	switched atomic.Bool
	// inCapture: the next capture itself finds the desktop changed to one that
	// shows picture 5, starts over and has no frame.
	inCapture atomic.Bool
	onLost    func()
	// deliver: that capture has the first frame of the new desktop.
	deliver bool
}

func (c *switchingScreen) ConsumeDesktopSwitch() bool { return c.switched.Swap(false) }
func (c *switchingScreen) OnSecureDesktop() bool      { return false }
func (c *switchingScreen) lost() bool {
	if !c.inCapture.Swap(false) {
		return false
	}
	c.set(func() { c.px, c.dirty = 5, c.deliver })
	c.switched.Store(true)
	c.onLost()
	return !c.deliver
}
func (c *switchingScreen) Capture() (*image.RGBA, error) {
	if c.lost() {
		return nil, nil
	}
	return c.fakeDXGI.Capture()
}

type switchingGPU struct{ *switchingScreen }

func (c switchingGPU) CaptureTexture() (uintptr, error) {
	if c.lost() {
		return 0, nil
	}
	return fakeGPU{c.fakeDXGI}.CaptureTexture()
}
func (c switchingGPU) ReleaseTexture()        { fakeGPU{c.fakeDXGI}.ReleaseTexture() }
func (switchingGPU) GetD3D11Device() uintptr  { return 1 }
func (switchingGPU) GetD3D11Context() uintptr { return 1 }

// refeedH264 gives its last picture out again on idle iterations, like the
// software Media Foundation encoder.
type refeedH264 struct {
	*fakeH264
	left      atomic.Int32
	noRefresh bool
}

func (e *refeedH264) CatchUpIdle() ([]byte, error) {
	e.mu.Lock()
	px := e.last
	e.mu.Unlock()
	if px == 0 || e.left.Load() <= 0 {
		return nil, nil
	}
	e.left.Add(-1)
	return e.encode(px)
}

func (e *refeedH264) RefreshesQuality() bool { return !e.noRefresh }

func (e *fakeH264) DropOldPictures() {
	e.mu.Lock()
	e.last, e.queue = 0, nil
	e.mu.Unlock()
}

func (r *freshRig) useRefeed() *refeedH264 {
	e := &refeedH264{fakeH264: r.enc}
	r.s.encoder.Store(&VideoEncoder{backend: e, width: 16, height: 16})
	return e
}

func setOrdinaryDesktop(t *testing.T, ok *atomic.Bool) {
	prev := onOrdinaryDesktop
	onOrdinaryDesktop = ok.Load
	t.Cleanup(func() { onOrdinaryDesktop = prev })
}

var switchingKinds = map[string]func(c *switchingScreen) ScreenCapturer{
	"CPU branch": func(c *switchingScreen) ScreenCapturer { return c },
	"GPU branch": func(c *switchingScreen) ScreenCapturer { return switchingGPU{c} },
}

// The picture sent for a request is the one of the desktop now shown.
func TestNoPictureOfTheDesktopThatWasLeft(t *testing.T) {
	for kind, wrap := range switchingKinds {
		for name, change := range map[string]func(c *switchingScreen, ordinary *atomic.Bool){
			"the capture finds the change": func(c *switchingScreen, _ *atomic.Bool) { c.inCapture.Store(true) },
			"the capture finds the change and has a frame": func(c *switchingScreen, _ *atomic.Bool) {
				c.inCapture.Store(true)
			},
			"the desktop has no name": func(c *switchingScreen, ordinary *atomic.Bool) {
				ordinary.Store(false)
				c.set(func() { c.px, c.dirty = 5, false })
			},
		} {
			for _, repaint := range []bool{true, false} {
				t.Run(fmt.Sprintf("%s, %s, repaint %v", kind, name, repaint), func(t *testing.T) {
					synctest.Test(t, func(t *testing.T) {
						var ordinary atomic.Bool
						ordinary.Store(true)
						setOrdinaryDesktop(t, &ordinary)
						sw := &switchingScreen{}
						r := newFreshRig(t, loopKind{gpu: kind == "GPU branch", cap: func(c *fakeScreen) ScreenCapturer {
							sw.fakeDXGI = fakeDXGI{c}
							return wrap(sw)
						}})
						refeed := r.useRefeed()
						r.setEnc(func(e *fakeH264) { e.gpu = r.kind.gpu })
						r.start()
						r.screen.set(func() { r.screen.noRepaint = !repaint })
						if sw.deliver = strings.Contains(name, "has a frame"); sw.deliver {
							r.setEnc(func(e *fakeH264) { e.hold = 1 })
							r.screen.draw(1) // stays inside the encoder
							time.Sleep(100 * ms)
							r.sink.take()
						}
						r.request()
						sw.onLost = func() { refeed.left.Store(31) }
						change(sw, &ordinary)
						time.Sleep(20 * ms) // the capture that was under way
						if !ordinary.Load() {
							sw.onLost()
						}
						time.Sleep(5 * time.Second)
						got := r.sink.take()
						if n := pictures(got, 1); n != 0 {
							t.Errorf("%d frames of the old desktop: %v", n, got)
						}
						if repaint && keyframes(got) == 0 {
							t.Errorf("frames = %v, want a keyframe of the new desktop", got)
						}
						r.stop()
					})
				})
			}
		}
	}
}

func TestIsOrdinaryDesktop(t *testing.T) {
	for name, want := range map[string]bool{"Default": true, "default": true, "": false, "Winlogon": false, "Screen-saver": false} {
		if got := isOrdinaryDesktop(name); got != want {
			t.Errorf("isOrdinaryDesktop(%q) = %v", name, got)
		}
	}
}

// Two answers are as far apart as the line needs for the first one. The sizes
// are those of OpenH264 keyframes of a 1920x1080 desktop at these bitrates.
func TestAnswersFitTheLine(t *testing.T) {
	for _, tc := range []struct {
		bitrate, size int
		want          time.Duration
	}{
		{500_000, 68_754, 1650 * ms},
		{500_000, 89_000, 2136 * ms},
		{1_000_000, 84_926, 1019 * ms},
		{2_500_000, 88_908, 500 * ms},
		{10_000_000, 146_094, 500 * ms},
		{500_000, 1_000_000, 5 * time.Second},
	} {
		t.Run(fmt.Sprintf("%d bytes at %d", tc.size, tc.bitrate), func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				r.bitrate(tc.bitrate)
				r.setEnc(func(e *fakeH264) { e.keySize = tc.size })
				for range 1000 { // 20 s
					r.request()
					time.Sleep(20 * ms)
				}
				got := r.sink.take()
				if len(got) < 3 || keyframes(got) != len(got) {
					t.Errorf("frames = %v, want only keyframes", got)
				}
				for i := 1; i < len(got); i++ {
					if d := got[i].at.Sub(got[i-1].at); d < tc.want || d > tc.want+100*ms {
						t.Errorf("answers %v apart, want %v", d, tc.want)
					}
				}
				// A monitor switch does not wait for it.
				at := time.Now()
				r.switchTo(r.kind, 2, 16, 16)
				time.Sleep(200 * ms)
				if got := r.sink.take(); keyframes(got) != 1 || got[0].px != 2 {
					t.Errorf("after the switch at %v: %v, want a keyframe at once", at, got)
				}
				r.stop()
			})
		})
	}
}

// Nothing of the old monitor goes out after monitor_switched: not what the
// encoder keeps, nor what is still inside it, nor a capture that is under way.
func TestNoPictureOfTheOldMonitor(t *testing.T) {
	for name, tune := range map[string]func(r *freshRig, e *refeedH264){
		"kept by the encoder": func(_ *freshRig, e *refeedH264) { e.left.Store(31) },
		"inside the encoder":  func(r *freshRig, _ *refeedH264) { r.setEnc(func(e *fakeH264) { e.hold = 1 }); r.request() },
		"captured meanwhile": func(r *freshRig, _ *refeedH264) {
			r.screen.set(func() { r.screen.slow = 40 * ms })
			r.screen.draw(1)
			r.request()
		},
		"one more, repeatedly":  func(r *freshRig, e *refeedH264) { e.left.Store(31); r.request() },
		"cached encoded sample": func(r *freshRig, _ *refeedH264) {},
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				e := r.useRefeed()
				r.start()
				tune(r, e)
				time.Sleep(20 * ms)
				next := newFakeScreen(2)
				next.dirty, next.noRepaint = false, true // no frame until something moves
				prev := openDisplayCapturer
				openDisplayCapturer = func(CaptureConfig) (ScreenCapturer, error) { return r.kind.cap(next), nil }
				r.s.switchMonitor(1)
				openDisplayCapturer = prev
				from := time.Now()
				time.Sleep(700 * ms)
				r.s.lastEncodedMu.RLock()
				if f := r.s.lastEncodedFrame; len(f) > 5 && f[5] == 1 {
					t.Error("the old monitor's encoded frame is still cached")
				}
				r.s.lastEncodedMu.RUnlock()
				next.draw(3)
				time.Sleep(100 * ms)
				next.draw(4)
				time.Sleep(3 * time.Second)
				var late []sentFrame
				for _, f := range r.sink.take() {
					if !f.at.Before(from) {
						late = append(late, f)
					}
				}
				if n := pictures(late, 1); n != 0 {
					t.Errorf("%d frames of the old monitor: %v", n, late)
				}
				if keyframes(late) == 0 {
					t.Errorf("frames = %v, want a keyframe of the new monitor", late)
				}
				r.stop()
			})
		})
	}
}

// After an answer the picture is refined, unless the encoder does it by itself
// or the line is slow.
func TestAnswerIsRefined(t *testing.T) {
	for name, tc := range map[string]struct {
		bitrate int
		refeed  bool
		none    bool // it only pushes held frames out, like the hardware MFT
		want    int
	}{
		"2.5 Mbit/s": {2_500_000, false, false, 30}, "1 Mbit/s": {1_000_000, false, false, 30},
		"below 1 Mbit/s": {999_999, false, false, 0}, "encoder with its own": {2_500_000, true, false, 0},
		"encoder that only catches up": {2_500_000, true, true, 30},
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				if tc.refeed {
					r.useRefeed().noRefresh = tc.none
				}
				r.bitrate(tc.bitrate)
				r.start()
				r.screen.set(func() { r.screen.noRepaint = !r.kind.gpu; r.repaints = 0 })
				captured := r.s.lastCaptureUnixNano.Load()
				r.request()
				time.Sleep(10 * time.Second)
				got := r.sink.take()
				want := 1 + tc.want
				if r.kind.gpu {
					want = 1
				}
				if len(got) != want || keyframes(got) != 1 || !got[0].key {
					t.Errorf("%d frames, %d keyframes, want a keyframe and %d more", len(got), keyframes(got), want-1)
				} else if want > 1 {
					if d := got[want-1].at.Sub(got[0].at); d < 1900*ms || d > 2300*ms {
						t.Errorf("refined for %v, want about 2 s", d)
					}
				}
				if r.kind.name == "DXGI, CPU branch" && r.s.lastCaptureUnixNano.Load() != captured {
					t.Error("the refinement counted as a sign of life of the capturer")
				}
				if n := r.countRepaints(); !r.kind.gpu && n != 0 {
					t.Errorf("%d repaints", n)
				}
				r.stop()
			})
		})
	}
}

func TestRefinementStops(t *testing.T) {
	for name, tc := range map[string]struct {
		do func(r *freshRig)
		ok func(got []sentFrame) bool
	}{
		"on a change": {func(r *freshRig) { r.screen.draw(2) },
			func(got []sentFrame) bool { return len(got) == 1 && got[0].px == 2 }},
		"on a request": {func(r *freshRig) { r.request() },
			func(got []sentFrame) bool { return len(got) == 31 && got[0].key }},
		"on a request that has to wait": {func(r *freshRig) {
			r.s.requestFreshFrame(time.Now().Add(time.Second))
		}, func(got []sentFrame) bool { return len(got) == 31 && got[0].key }},
		"on a monitor switch": {func(r *freshRig) { r.switchTo(r.kind, 2, 16, 16) },
			func(got []sentFrame) bool { return len(got) > 0 && pictures(got, 1) == 0 && got[0].key }},
		"on a slower line": {func(r *freshRig) { r.bitrate(500_000) },
			func(got []sentFrame) bool { return len(got) == 0 }},
		"when the session is over": {func(r *freshRig) { close(r.s.done); <-r.loop },
			func(got []sentFrame) bool { return len(got) == 0 }},
	} {
		t.Run(name, func(t *testing.T) {
			for _, k := range loopKinds[:3] {
				t.Run(k.name, func(t *testing.T) {
					synctest.Test(t, func(t *testing.T) {
						r := newFreshRig(t, k)
						r.bitrate(2_500_000)
						r.start()
						r.request()
						time.Sleep(630 * ms) // between two iterations of every loop
						r.sink.take()
						tc.do(r)
						time.Sleep(5 * time.Second)
						if got := r.sink.take(); !tc.ok(got) {
							t.Errorf("frames = %v", got)
						}
						if name == "when the session is over" {
							r.s.doCleanup()
							return
						}
						r.stop()
					})
				})
			}
		})
	}
}

// An encoder that gives nothing out is not fed for ever.
func TestRefinementIsLimited(t *testing.T) {
	for _, k := range loopKinds[:3] {
		t.Run(k.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := newFreshRig(t, k)
				r.bitrate(2_500_000)
				r.start()
				r.request()
				time.Sleep(50 * ms)
				var before int
				r.setEnc(func(e *fakeH264) { e.drop = 1 << 30; before = e.encodes })
				time.Sleep(10 * time.Second)
				r.setEnc(func(e *fakeH264) {
					if n := e.encodes - before; n != 30 {
						t.Errorf("%d more encodes, want 30", n)
					}
				})
				r.stop()
			})
		})
	}
}

// Without a kept picture the refinement ends; it asks for no repaint.
func TestRefinementAsksForNoRepaint(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var ordinary atomic.Bool
		ordinary.Store(true)
		setOrdinaryDesktop(t, &ordinary)
		r := newFreshRig(t, loopKinds[2])
		r.bitrate(2_500_000)
		r.start()
		r.request()
		time.Sleep(500 * ms)
		ordinary.Store(false)
		r.sink.take()
		time.Sleep(5 * time.Second)
		if got := r.sink.take(); len(got) != 0 {
			t.Errorf("frames = %v", got)
		}
		if n := r.countRepaints(); n != 0 {
			t.Errorf("%d repaints", n)
		}
		r.stop()
	})
}

func TestUnansweredRequestsWarnOnceAMinute(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		var out bytes.Buffer
		prev := slog.Default()
		slog.SetDefault(slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: slog.LevelWarn})))
		defer slog.SetDefault(prev)
		r.start()
		r.setEnc(func(e *fakeH264) { e.drop = 1 << 30 })
		for range 1500 { // 150 s
			r.request()
			time.Sleep(100 * ms)
		}
		r.stop()
		if n := strings.Count(out.String(), "No keyframe could be sent"); n != 3 {
			t.Errorf("%d warnings in 150 s, want 3", n)
		}
	})
}

func TestKeptPictureIsFreed(t *testing.T) {
	t.Run("when the session ends", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			r := newFreshRig(t, loopKinds[2])
			r.start()
			r.stop()
			if r.s.fresh.kept != nil || r.s.fresh.keptFrom != nil {
				t.Error("still kept")
			}
		})
	})
	t.Run("on the GPU branch", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			r := newFreshRig(t, loopKinds[3])
			r.s.retireFrame(r.s.capturer, r.screen.picture(), true)
			r.start()
			r.stop2(func() {
				if r.s.fresh.kept != nil {
					t.Error("still kept")
				}
			})
		})
	})
}

// stop2 runs check between the end of the loop and the clean-up.
func (r *freshRig) stop2(check func()) {
	close(r.s.done)
	<-r.loop
	check()
	r.s.doCleanup()
}

// A repaint brought the answer; a change soon after it still ends the refinement.
func TestChangeAfterARepaintEndsTheRefinement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var ordinary atomic.Bool
		ordinary.Store(true)
		setOrdinaryDesktop(t, &ordinary)
		r := newFreshRig(t, loopKinds[2])
		r.bitrate(2_500_000)
		r.start()
		ordinary.Store(false) // the kept picture is not used
		r.request()
		time.Sleep(80 * ms)
		ordinary.Store(true)
		time.Sleep(320 * ms)
		if got := r.sink.take(); len(got) < 3 || r.countRepaints() == 0 {
			t.Errorf("frames = %v, want the answer from a repaint and its refinement", got)
		}
		r.screen.draw(2)
		time.Sleep(5 * time.Second)
		if got := r.sink.take(); pictures(got, 2) != 1 {
			t.Errorf("frames = %v, want picture 2 once", got)
		}
		r.stop()
	})
}

// Every request drops what the encoder has kept since the one before.
func TestEachRequestDropsTheEncodersPictures(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var ordinary atomic.Bool
		setOrdinaryDesktop(t, &ordinary)
		r := newFreshRig(t, loopKinds[3])
		e := r.useRefeed()
		r.start()
		r.screen.set(func() { r.screen.noRepaint = true })
		for i := range 2 {
			r.screen.draw(byte(2 + i))
			time.Sleep(5 * time.Second)
			r.sink.take()
			r.request()
			time.Sleep(50 * ms)
			e.left.Store(5)
			time.Sleep(5 * time.Second)
			if got := r.sink.take(); len(got) != 0 {
				t.Errorf("request %d: %v", i, got)
			}
			e.left.Store(0)
		}
		r.stop()
	})
}

func TestPLIBeforeTheFirstFrameIsNotTheIdleTimer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[0])
		var l pliLimiter
		r.pli(&l)
		r.start()
		r.pli(&l)
		time.Sleep(time.Second)
		if got := r.sink.take(); keyframes(got) != 1 {
			t.Errorf("frames = %v, want one keyframe", got)
		}
		r.stop()
	})
}

type secureScreen struct{ *switchingScreen }

func (secureScreen) OnSecureDesktop() bool { return true }

// A desktop switch starts a new still period and drops the encoded frame that
// is cached; none is sent while a monitor switch is pending.
func TestDesktopSwitchDropsTheCachedFrame(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[2])
		defer r.s.inputHandler.(*SafeInput).Close()
		sw := &switchingScreen{fakeDXGI: fakeDXGI{r.screen}}
		r.s.capturer = secureScreen{sw}
		r.s.cacheEncodedFrame([]byte{0, 0, 0, 1, 0x65, 1, 1})
		r.s.capturerSwapped.Store(true)
		if r.s.maybeResendCachedFrameOnSecureDesktop(r.s.capturer, 16*ms) {
			t.Error("the cached frame was sent with a monitor switch pending")
		}
		r.s.capturerSwapped.Store(false)
		if !r.s.maybeResendCachedFrameOnSecureDesktop(r.s.capturer, 16*ms) {
			t.Error("the cached frame was not sent")
		}
		r.s.idleAnswered.Store(true)
		sw.switched.Store(true)
		r.s.handleDesktopSwitch()
		if r.s.lastEncodedFrame != nil {
			t.Error("the old desktop's frame is still cached")
		}
		if r.s.idleAnswered.Load() {
			t.Error("the still period goes on")
		}
	})
}

type hardwareH264 struct{ *fakeH264 }

func (hardwareH264) IsHardware() bool { return true }

// The switch back to the ordinary desktop can bring the hardware encoder back;
// the iteration that found it must not go on with the closed one.
func TestIterationEndsWhenTheSwitchReplacesTheEncoder(t *testing.T) {
	hardwareFactoriesMu.Lock()
	prev := hardwareFactories
	hardwareFactories = []taggedFactory{{factory: func(EncoderConfig) (encoderBackend, error) { return hardwareH264{&fakeH264{}}, nil }}}
	hardwareFactoriesMu.Unlock()
	defer func() {
		hardwareFactoriesMu.Lock()
		hardwareFactories = prev
		hardwareFactoriesMu.Unlock()
	}()
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		defer r.s.inputHandler.(*SafeInput).Close()
		sw := &switchingScreen{fakeDXGI: fakeDXGI{r.screen}}
		r.s.capturer = switchingGPU{sw}
		old := r.s.encoder.Load()
		if !r.s.keepsDesktop(old) {
			t.Error("ended without a switch")
		}
		sw.switched.Store(true)
		if r.s.keepsDesktop(old) {
			t.Error("the iteration goes on with the old encoder")
		}
		if !r.s.encoder.Load().BackendIsHardware() {
			t.Error("the encoder was not replaced")
		}
	})
}
