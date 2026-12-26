//go:build linux

package x11

import (
	"encoding/hex"
	"fmt"
	"image"
	"math"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/shm"
	"github.com/jezek/xgb/xproto"
	"golang.org/x/sys/unix"
)

// Conn is a per-instance X11 connection with an optional MIT-SHM capture path.
type Conn struct {
	mu   sync.Mutex
	x    *xgb.Conn
	root xproto.Window
	// geo is the root size and the frame CaptureBGRX grabs, re-read on the
	// capture path (#11754, #13052).
	geo captureGeometry

	useShm bool
	shmID  int
	shmBuf []byte
	shmSeg shm.Seg
	// wantShm is set by Open: a resize re-provisions the SHM segment only for
	// a capture connection, never for an OpenBare one.
	wantShm bool

	// ownerUID is the uid of the session/X-server owner (from DisplayTarget).
	// The agent runs as root but the X server on xrdp/GDM runs as this
	// non-root user, so the SHM segment must be chowned to it after
	// creation for the server to be able to attach.
	ownerUID int
}

// openShared performs the dial + cookie auth + connection setup that both Open
// and OpenBare need, stopping short of any MIT-SHM provisioning. Failures are
// classified so callers can distinguish a socket-level failure (ErrConnectFailed)
// from a rejected handshake/authentication (ErrAuthFailed); the original message
// text is preserved as the %v detail.
func openShared(target DisplayTarget) (*Conn, error) {
	num, err := displayNumber(target.Display)
	if err != nil {
		return nil, err
	}
	sock, err := net.Dial("unix", "/tmp/.X11-unix/X"+num)
	if err != nil {
		return nil, fmt.Errorf("%w: dial X socket: %v", ErrConnectFailed, err)
	}
	// Talk only to a server run by root or the display's owner, checked on the
	// connection itself, before the cookie is sent.
	peerUID, err := xServerPeerUID(sock)
	if err != nil {
		_ = sock.Close()
		return nil, fmt.Errorf("%w: X server credentials: %v", ErrConnectFailed, err)
	}
	if !xServerPeerAllowed(peerUID, target.OwnerUID) {
		_ = sock.Close()
		return nil, fmt.Errorf("%w: X server on %s runs as uid %d, not root or the display owner (uid %d)",
			ErrConnectFailed, target.Display, peerUID, target.OwnerUID)
	}

	cookieHex := ""
	if target.XauthPath != "" {
		if blob, rerr := os.ReadFile(target.XauthPath); rerr == nil {
			host, _ := os.Hostname()
			if cookie, ferr := FindMitMagicCookie(blob, num, host); ferr == nil {
				cookieHex = hex.EncodeToString(cookie)
			}
		}
	}

	x, err := xgb.NewConnNetWithCookieHex(sock, cookieHex)
	if err != nil {
		_ = sock.Close()
		return nil, fmt.Errorf("%w: x11 auth/connect: %v", ErrAuthFailed, err)
	}

	setup := xproto.Setup(x)
	screen := setup.DefaultScreen(x)
	return &Conn{
		x:    x,
		root: screen.Root,
		geo: captureGeometry{
			rootW:   int(screen.WidthInPixels),
			rootH:   int(screen.HeightInPixels),
			monitor: -1,
		},
		ownerUID: target.OwnerUID,
	}, nil
}

// Open dials the display's unix socket, injects the MIT-MAGIC-COOKIE-1, and
// negotiates MIT-SHM. All state lives on the returned Conn — nothing global.
func Open(target DisplayTarget) (*Conn, error) {
	c, err := openShared(target)
	if err != nil {
		return nil, err
	}
	c.wantShm = true
	c.initShm()
	return c, nil
}

// OpenBare is Open without MIT-SHM provisioning. Connections that never capture
// a frame (the cursor tracker, the input injector, and the capability probe)
// use it to avoid allocating a SysV shared-memory segment per session. useShm
// stays false, so a Conn from OpenBare that ever did capture would transparently
// fall back to the core-protocol path.
func OpenBare(target DisplayTarget) (*Conn, error) {
	return openShared(target)
}

// xServerPeerUID returns the uid of the process listening on the other end of
// an X unix socket connection (SO_PEERCRED).
func xServerPeerUID(c net.Conn) (int, error) {
	uc, ok := c.(*net.UnixConn)
	if !ok {
		return 0, fmt.Errorf("not a unix socket")
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return 0, err
	}
	if credErr != nil {
		return 0, credErr
	}
	return int(cred.Uid), nil
}

func displayNumber(display string) (string, error) {
	d := strings.TrimPrefix(display, ":")
	if i := strings.IndexByte(d, '.'); i >= 0 {
		d = d[:i]
	}
	if _, err := strconv.Atoi(d); err != nil {
		return "", fmt.Errorf("bad display %q", display)
	}
	return d, nil
}

func (c *Conn) initShm() {
	if err := shm.Init(c.x); err != nil {
		c.useShm = false
		return
	}
	size := c.geo.rootW * c.geo.rootH * 4
	id, err := unix.SysvShmGet(unix.IPC_PRIVATE, size, unix.IPC_CREAT|0o600)
	if err != nil {
		c.useShm = false
		return
	}
	// The agent runs as root, but on xrdp/GDM the X server that must attach
	// to this segment runs as the non-root session owner. Chown the segment
	// to that uid so root (agent) and the owner (X server) can both attach,
	// while other local users cannot read the framebuffer. Best-effort: if
	// this fails (or ownerUID is unknown), shm.AttachChecked below fails
	// cleanly and initShm falls back to the core-protocol capture path.
	if c.ownerUID > 0 && c.ownerUID <= math.MaxUint32 {
		var desc unix.SysvShmDesc
		if _, serr := unix.SysvShmCtl(id, unix.IPC_STAT, &desc); serr == nil {
			desc.Perm.Uid = uint32(c.ownerUID)
			_, _ = unix.SysvShmCtl(id, unix.IPC_SET, &desc)
		}
	}
	buf, err := unix.SysvShmAttach(id, 0, 0)
	if err != nil {
		_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
		c.useShm = false
		return
	}
	seg, err := shm.NewSegId(c.x)
	if err != nil {
		_ = unix.SysvShmDetach(buf)
		_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
		c.useShm = false
		return
	}
	if err := shm.AttachChecked(c.x, seg, uint32(id), false).Check(); err != nil {
		_ = unix.SysvShmDetach(buf)
		_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
		c.useShm = false
		return
	}
	// Mark for deletion now; the segment persists until both ends detach.
	_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
	c.useShm = true
	c.shmID = id
	c.shmBuf = buf
	c.shmSeg = seg
}

// Bounds returns the current root-window dimensions.
func (c *Conn) Bounds() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.geo.rootW, c.geo.rootH
}

// FrameSize returns the size CaptureBGRX grabs: the selected monitor, or the
// root window.
func (c *Conn) FrameSize() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f := c.geo.frame()
	return f.Dx(), f.Dy()
}

// FrameOrigin returns where the grabbed frame sits in root coordinates. Two
// same-size monitors swapping positions move it without changing FrameSize.
func (c *Conn) FrameOrigin() image.Point {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.geo.frame().Min
}

// SelectMonitor makes CaptureBGRX grab monitor index (in Monitors order) of a
// multi-monitor desktop instead of the whole root (#13052). One monitor, an
// index RandR does not report, or no RandR keeps the whole root.
func (c *Conn) SelectMonitor(index int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.x == nil || index < 0 || randr.Init(c.x) != nil {
		return
	}
	c.geo.monitor = index
	c.refreshGeometryLocked(time.Now(), true)
}

// XConn exposes the underlying connection for input/cursor/monitor helpers.
func (c *Conn) XConn() *xgb.Conn    { return c.x }
func (c *Conn) Root() xproto.Window { return c.root }

// CaptureBGRX grabs the selected monitor (see SelectMonitor) or the whole
// root. With SHM the pixels land in the shared segment (returned slice is
// owned by the Conn); the fallback allocates.
//
// It follows RandR changes (#11754): the geometry is re-read at most once per
// rootGeometryCheckEvery, and at once after a failed grab, which is how a
// shrink or an unplug shows up (GetImage outside the root fails). The
// returned w x h is the size actually grabbed; the session resizes its
// encoder from it.
func (c *Conn) CaptureBGRX() ([]byte, int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshGeometryLocked(time.Now(), false)
	pix, w, h, err := c.captureLocked()
	if err != nil && c.refreshGeometryLocked(time.Now(), true) {
		return c.captureLocked()
	}
	return pix, w, h, err
}

// refreshGeometryLocked re-reads the geometry when due. A resized root
// re-provisions the SHM segment, sized to the root so it holds any monitor
// in it. It reports whether the grabbed frame changed. Caller holds c.mu.
func (c *Conn) refreshGeometryLocked(now time.Time, force bool) bool {
	if c.x == nil {
		return false
	}
	rootChanged, changed := c.geo.refresh(c, now, force)
	if rootChanged {
		c.releaseShmLocked()
		if c.wantShm {
			c.initShm()
		}
	}
	return changed
}

func (c *Conn) rootSize() (int, int, error) {
	geo, err := xproto.GetGeometry(c.x, xproto.Drawable(c.root)).Reply()
	if err != nil {
		return 0, 0, err
	}
	return int(geo.Width), int(geo.Height), nil
}

func (c *Conn) monitors() ([]MonitorGeom, error) { return monitorList(c.x, c.root, false) }

// releaseShmLocked detaches the SHM segment, if any. Caller holds c.mu.
func (c *Conn) releaseShmLocked() {
	if !c.useShm {
		return
	}
	_ = shm.Detach(c.x, c.shmSeg)
	_ = unix.SysvShmDetach(c.shmBuf)
	c.useShm = false
	c.shmBuf = nil
}

// captureLocked grabs the current frame. Caller holds c.mu.
func (c *Conn) captureLocked() ([]byte, int, int, error) {
	f := c.geo.frame()
	x, y, w, h := int16(f.Min.X), int16(f.Min.Y), f.Dx(), f.Dy()
	if c.useShm && w*h*4 <= len(c.shmBuf) {
		_, err := shm.GetImage(c.x, xproto.Drawable(c.root), x, y, uint16(w), uint16(h),
			0xffffffff, byte(xproto.ImageFormatZPixmap), c.shmSeg, 0).Reply()
		if err != nil {
			return nil, 0, 0, fmt.Errorf("shm getimage: %w", err)
		}
		return c.shmBuf[:w*h*4], w, h, nil
	}
	reply, err := xproto.GetImage(c.x, xproto.ImageFormatZPixmap, xproto.Drawable(c.root),
		x, y, uint16(w), uint16(h), 0xffffffff).Reply()
	if err != nil {
		return nil, 0, 0, fmt.Errorf("getimage: %w", err)
	}
	return reply.Data, w, h, nil
}

// CaptureRegionBGRX grabs a sub-region via the core protocol (always allocates).
func (c *Conn) CaptureRegionBGRX(x, y, w, h int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	reply, err := xproto.GetImage(c.x, xproto.ImageFormatZPixmap, xproto.Drawable(c.root),
		int16(x), int16(y), uint16(w), uint16(h), 0xffffffff).Reply()
	if err != nil {
		return nil, fmt.Errorf("getimage region: %w", err)
	}
	return reply.Data, nil
}

// Close detaches SHM and closes the X connection. Safe to call twice.
func (c *Conn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.x != nil {
		c.releaseShmLocked()
		c.x.Close()
		c.x = nil
	}
	return nil
}
