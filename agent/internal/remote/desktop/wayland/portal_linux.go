//go:build linux

package wayland

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/godbus/dbus/v5"
)

// portalSession is one RemoteDesktop + ScreenCast share. GNOME rejects
// persist_mode on this session ("Remote desktop sessions cannot persist"),
// so every connect shows the share dialog again. Do not set persist_mode
// or restore_token.
type portalSession struct {
	conn    *dbus.Conn
	bus     dbus.BusObject
	session dbus.ObjectPath
	node    uint32
	pw      *os.File
	done    chan struct{}
	mu      sync.Mutex
	once    sync.Once
}

func (s *portalSession) Close() {
	if s == nil {
		return
	}
	// Input uses the same fields. Take the lock so a pointer event cannot
	// run on a session this call is tearing down.
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeLocked()
}

func (s *portalSession) closeLocked() {
	s.once.Do(func() {
		if s.done != nil {
			close(s.done)
		}
	})
	if s.session != "" && s.conn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		obj := s.conn.Object("org.freedesktop.portal.Desktop", s.session)
		_ = obj.CallWithContext(ctx, "org.freedesktop.portal.Session.Close", 0).Err
		s.session = ""
	}
	if s.pw != nil {
		_ = s.pw.Close()
		s.pw = nil
	}
	if s.conn != nil {
		_ = s.conn.Close()
		s.conn = nil
	}
}

// releasePipeWire closes this process's copy of the PipeWire fd after the
// capture pipeline has inherited its own. Closing it must not close the child's.
func (s *portalSession) releasePipeWire() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pw != nil {
		_ = s.pw.Close()
		s.pw = nil
	}
}

func (s *portalSession) call(method string, args ...any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil || s.session == "" || s.bus == nil {
		return desktop.ErrShareStopped
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return s.bus.CallWithContext(ctx, method, 0, args...).Err
}

func (s *portalSession) pointerMotion(x, y float64) error {
	s.mu.Lock()
	session, node := s.session, s.node
	s.mu.Unlock()
	return s.call("org.freedesktop.portal.RemoteDesktop.NotifyPointerMotionAbsolute",
		session, map[string]dbus.Variant{}, node, x, y)
}

func (s *portalSession) pointerButton(button, state uint32) error {
	s.mu.Lock()
	session := s.session
	s.mu.Unlock()
	return s.call("org.freedesktop.portal.RemoteDesktop.NotifyPointerButton",
		session, map[string]dbus.Variant{}, button, state)
}

func (s *portalSession) pointerAxis(axis uint32, steps int32) error {
	s.mu.Lock()
	session := s.session
	s.mu.Unlock()
	return s.call("org.freedesktop.portal.RemoteDesktop.NotifyPointerAxisDiscrete",
		session, map[string]dbus.Variant{}, axis, steps)
}

func (s *portalSession) keyboardKeysym(keysym, state uint32) error {
	s.mu.Lock()
	session := s.session
	s.mu.Unlock()
	return s.call("org.freedesktop.portal.RemoteDesktop.NotifyKeyboardKeysym",
		session, map[string]dbus.Variant{}, keysym, state)
}

type streamGeom struct {
	node uint32
	w, h int
}

type portalResult struct {
	results map[string]dbus.Variant
	err     error
}

type dispatcher struct {
	mu      sync.Mutex
	waiters map[dbus.ObjectPath]chan portalResult
	early   map[dbus.ObjectPath]portalResult
}

func newDispatcher() *dispatcher {
	return &dispatcher{
		waiters: map[dbus.ObjectPath]chan portalResult{},
		early:   map[dbus.ObjectPath]portalResult{},
	}
}

func (d *dispatcher) deliver(path dbus.ObjectPath, res portalResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if ch, ok := d.waiters[path]; ok {
		ch <- res
		return
	}
	d.early[path] = res
}

func (d *dispatcher) arm(path dbus.ObjectPath) chan portalResult {
	d.mu.Lock()
	defer d.mu.Unlock()
	ch := make(chan portalResult, 1)
	if res, ok := d.early[path]; ok {
		delete(d.early, path)
		ch <- res
	}
	d.waiters[path] = ch
	return ch
}

func handshake(ctx context.Context) (*portalSession, streamGeom, error) {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return nil, streamGeom{}, fmt.Errorf("session bus: %w", err)
	}
	if err := conn.AddMatchSignal(
		dbus.WithMatchInterface("org.freedesktop.portal.Request"),
		dbus.WithMatchMember("Response"),
		dbus.WithMatchSender("org.freedesktop.portal.Desktop"),
	); err != nil {
		_ = conn.Close()
		return nil, streamGeom{}, err
	}
	signals := make(chan *dbus.Signal, 16)
	conn.Signal(signals)
	disp := newDispatcher()
	s := &portalSession{
		conn: conn,
		bus:  conn.Object("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop"),
		done: make(chan struct{}),
	}
	go func() {
		for {
			select {
			case <-s.done:
				return
			case sig, ok := <-signals:
				if !ok || sig == nil || sig.Name != "org.freedesktop.portal.Request.Response" {
					if !ok || sig == nil {
						return
					}
					continue
				}
				res, err := decodeResponse(sig)
				disp.deliver(sig.Path, portalResult{results: res, err: err})
			}
		}
	}()

	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	slog.Info("wayland capture creating portal session")
	created, err := portalCall(ctx, conn, disp, s.bus, "org.freedesktop.portal.RemoteDesktop.CreateSession", "create"+suffix, 15*time.Second,
		map[string]dbus.Variant{
			"session_handle_token": dbus.MakeVariant("breeze" + suffix),
			"handle_token":         dbus.MakeVariant("create" + suffix),
		})
	if err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("CreateSession: %w", err)
	}
	session, err := objectPathResult(created, "session_handle")
	if err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("CreateSession: %w", err)
	}
	s.session = session

	if _, err := portalCall(ctx, conn, disp, s.bus, "org.freedesktop.portal.ScreenCast.SelectSources", "select"+suffix, 15*time.Second,
		session, map[string]dbus.Variant{
			"types":        dbus.MakeVariant(uint32(1)), // monitors
			"multiple":     dbus.MakeVariant(false),
			"cursor_mode":  dbus.MakeVariant(uint32(2)), // embed the cursor
			"handle_token": dbus.MakeVariant("select" + suffix),
		}); err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("SelectSources: %w", err)
	}

	if _, err := portalCall(ctx, conn, disp, s.bus, "org.freedesktop.portal.RemoteDesktop.SelectDevices", "devices"+suffix, 15*time.Second,
		session, map[string]dbus.Variant{
			"types":        dbus.MakeVariant(uint32(3)), // keyboard | pointer
			"handle_token": dbus.MakeVariant("devices" + suffix),
		}); err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("SelectDevices: %w", err)
	}

	slog.Info("wayland capture waiting for the share dialog")
	started, err := portalCall(ctx, conn, disp, s.bus, "org.freedesktop.portal.RemoteDesktop.Start", "start"+suffix, 20*time.Second,
		session, "", map[string]dbus.Variant{
			"handle_token": dbus.MakeVariant("start" + suffix),
		})
	if err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("start: %w", err)
	}
	geom, err := streamGeometry(started)
	if err != nil {
		s.Close()
		return nil, streamGeom{}, err
	}
	s.node = geom.node

	var fd dbus.UnixFD
	if err := s.bus.CallWithContext(ctx, "org.freedesktop.portal.ScreenCast.OpenPipeWireRemote", 0,
		session, map[string]dbus.Variant{}).Store(&fd); err != nil {
		s.Close()
		return nil, streamGeom{}, fmt.Errorf("OpenPipeWireRemote: %w", err)
	}
	s.pw = os.NewFile(uintptr(fd), "pipewire")
	if s.pw == nil {
		s.Close()
		return nil, streamGeom{}, errors.New("OpenPipeWireRemote returned a bad fd")
	}
	return s, geom, nil
}

func portalCall(ctx context.Context, conn *dbus.Conn, disp *dispatcher, bus dbus.BusObject, method, token string, wait time.Duration, args ...any) (map[string]dbus.Variant, error) {
	if dl, ok := ctx.Deadline(); ok {
		if remain := time.Until(dl); remain < wait {
			wait = remain
		}
	}
	if wait < 0 {
		wait = 0
	}
	predicted := requestPath(conn, token)
	ch := disp.arm(predicted)
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	call := bus.CallWithContext(callCtx, method, 0, args...)
	if call.Err != nil {
		return nil, call.Err
	}
	var got dbus.ObjectPath
	if err := call.Store(&got); err != nil {
		return nil, err
	}
	if got != predicted {
		ch = disp.arm(got)
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		return nil, fmt.Errorf("timed out waiting for %s", method)
	case res := <-ch:
		return res.results, res.err
	}
}

func requestPath(conn *dbus.Conn, token string) dbus.ObjectPath {
	name := ""
	for _, n := range conn.Names() {
		if strings.HasPrefix(n, ":") {
			name = strings.TrimPrefix(n, ":")
			break
		}
	}
	name = strings.ReplaceAll(name, ".", "_")
	return dbus.ObjectPath("/org/freedesktop/portal/desktop/request/" + name + "/" + token)
}

func decodeResponse(sig *dbus.Signal) (map[string]dbus.Variant, error) {
	if sig == nil || len(sig.Body) < 2 {
		return nil, errors.New("short portal response")
	}
	var code uint32
	switch n := sig.Body[0].(type) {
	case uint32:
		code = n
	case int32:
		code = uint32(n)
	default:
		return nil, fmt.Errorf("portal response code type %T", sig.Body[0])
	}
	results, ok := sig.Body[1].(map[string]dbus.Variant)
	if !ok {
		return nil, fmt.Errorf("portal response results type %T", sig.Body[1])
	}
	if err := errForPortalCode(code); err != nil {
		return nil, err
	}
	return results, nil
}

func objectPathResult(results map[string]dbus.Variant, key string) (dbus.ObjectPath, error) {
	v, ok := results[key]
	if !ok {
		return "", fmt.Errorf("missing %s", key)
	}
	switch p := v.Value().(type) {
	case dbus.ObjectPath:
		return p, nil
	case string:
		return dbus.ObjectPath(p), nil
	default:
		return "", fmt.Errorf("%s has type %T", key, v.Value())
	}
}

func streamGeometry(results map[string]dbus.Variant) (streamGeom, error) {
	v, ok := results["streams"]
	if !ok {
		return streamGeom{}, errors.New("start returned no streams")
	}
	var streams []struct {
		NodeID uint32
		Props  map[string]dbus.Variant
	}
	if err := dbus.Store([]any{v.Value()}, &streams); err != nil {
		return streamGeom{}, fmt.Errorf("decode streams: %w (%T)", err, v.Value())
	}
	if len(streams) == 0 || streams[0].NodeID == 0 {
		return streamGeom{}, errors.New("start returned an empty stream list")
	}
	size, ok := streams[0].Props["size"]
	if !ok {
		return streamGeom{}, errors.New("portal stream has no size")
	}
	val := size.Value()
	if inner, ok := val.(dbus.Variant); ok {
		val = inner.Value()
	}
	w, h, ok := sizeFromValue(val)
	if !ok {
		return streamGeom{}, fmt.Errorf("portal stream size is unreadable (%T)", val)
	}
	if _, err := frameByteSize(w, h); err != nil {
		return streamGeom{}, err
	}
	return streamGeom{node: streams[0].NodeID, w: w, h: h}, nil
}

var _ portalSender = (*portalSession)(nil)
