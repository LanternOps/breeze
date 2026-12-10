//go:build linux

package wayland

import (
	"bufio"
	"context"
	"fmt"
	"image"
	"image/draw"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

func newBackend() desktop.SessionBackend { return linuxBackend{} }

type linuxBackend struct{}

func (linuxBackend) Probe(ctx context.Context) error {
	return probeCapture(ctx, probeDeps{
		gst: func() bool {
			_, err := linuxsession.ResolveSystemBinary("gst-launch-1.0")
			return err == nil
		},
		plugin: func() bool { return pipewirePluginIn(pipewireLibRoots) },
		portal: sessionBusHasRemoteDesktop,
	})
}

func (linuxBackend) Open(ctx context.Context, _ desktop.CaptureConfig) (desktop.BackendSession, error) {
	portal, geom, err := handshake(ctx)
	if err != nil {
		return nil, err
	}
	share, err := startShare(portal, geom)
	if err != nil {
		portal.Close()
		return nil, err
	}
	return share, nil
}

// linuxShare is one portal share and the pipeline that turns its PipeWire
// fd into BGRx frames. Both stay in this process. The fd is never sent to
// the root agent.
type linuxShare struct {
	portal *portalSession
	pump   *framePump
	cmd    interface{ Wait() error }
	cancel context.CancelFunc
	once   sync.Once
}

func startShare(portal *portalSession, geom streamGeom) (*linuxShare, error) {
	gst, err := linuxsession.ResolveSystemBinary("gst-launch-1.0")
	if err != nil {
		return nil, err
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		return nil, err
	}
	// The Open context ends when Open returns. The pipeline has to outlive
	// that, until the share itself is closed.
	runCtx, cancel := context.WithCancel(context.Background())
	cmd := procspawn.CommandContext(runCtx, gst, gstRawArgs(geom.node)...)
	cmd.Stdout = stdoutW
	cmd.Stderr = stderrW
	cmd.ExtraFiles = []*os.File{portal.pw}
	if err := cmd.Start(); err != nil {
		cancel()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
		return nil, fmt.Errorf("gst-launch: %w", err)
	}
	_ = stdoutW.Close()
	_ = stderrW.Close()
	portal.releasePipeWire()
	go drainPipelineLog(stderrR)

	pump, err := startFramePump(runCtx, stdoutR, geom.w, geom.h, defaultFrameWait)
	if err != nil {
		cancel()
		_ = stdoutR.Close()
		_ = stderrR.Close()
		_ = cmd.Wait()
		return nil, err
	}
	return &linuxShare{portal: portal, pump: pump, cmd: cmd, cancel: cancel}, nil
}

func (s *linuxShare) Capturer() desktop.ScreenCapturer { return &wlCapturer{share: s} }

func (s *linuxShare) Input() desktop.InputHandler {
	return newPortalInput(s.portal, s.pump.currentErr)
}

func (s *linuxShare) Done() <-chan struct{} { return s.pump.done }

func (s *linuxShare) Err() error { return s.pump.currentErr() }

func (s *linuxShare) Close() error {
	s.once.Do(func() {
		s.pump.stop()
		s.cancel()
		s.portal.Close()
		done := make(chan struct{})
		go func() {
			_ = s.cmd.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	})
	return nil
}

type wlCapturer struct {
	share *linuxShare
}

func (c *wlCapturer) Capture() (*image.RGBA, error) { return c.share.pump.snapshot() }

func (c *wlCapturer) CaptureRegion(x, y, width, height int) (*image.RGBA, error) {
	img, err := c.Capture()
	if err != nil {
		return nil, err
	}
	r := image.Rect(x, y, x+width, y+height).Intersect(img.Bounds())
	if r.Empty() {
		return nil, fmt.Errorf("region outside the frame")
	}
	dst := image.NewRGBA(image.Rect(0, 0, r.Dx(), r.Dy()))
	draw.Draw(dst, dst.Bounds(), img, r.Min, draw.Src)
	return dst, nil
}

func (c *wlCapturer) GetScreenBounds() (int, int, error) { return c.share.pump.bounds() }

func (c *wlCapturer) Close() error { return c.share.Close() }

func (c *wlCapturer) IsBGRA() bool { return true }

// drainPipelineLog reads the pipeline's stderr to completion so a chatty
// gstreamer cannot block on a full pipe. Lines are truncated and limited.
func drainPipelineLog(r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1024), 16<<10)
	var gate logGate
	for sc.Scan() {
		if emit, skipped := gate.allow(); emit {
			line := sc.Text()
			if len(line) > 300 {
				line = line[:300] + "..."
			}
			slog.Warn("wayland capture pipeline", "line", line, "suppressed", skipped)
		}
	}
	_, _ = io.Copy(io.Discard, r)
}

type logGate struct {
	mu         sync.Mutex
	next       time.Time
	suppressed int
}

func (g *logGate) allow() (emit bool, skipped int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if now.Before(g.next) {
		g.suppressed++
		return false, 0
	}
	skipped = g.suppressed
	g.suppressed = 0
	g.next = now.Add(2 * time.Second)
	return true, skipped
}
