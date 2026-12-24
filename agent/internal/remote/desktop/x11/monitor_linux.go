//go:build linux

package x11

import (
	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/xproto"
)

// MonitorGeom is a display monitor's geometry (RandR 1.5).
type MonitorGeom struct {
	Name    string
	X, Y    int
	Width   int
	Height  int
	Primary bool
}

// Monitors queries RandR 1.5 GetMonitors, falling back to a single default
// monitor sized to the root screen when RandR is unavailable or reports none.
// Never returns an error — callers can always safely proceed with capture.
func Monitors(x *xgb.Conn, root xproto.Window, screenW, screenH int) ([]MonitorGeom, error) {
	if err := randr.Init(x); err != nil {
		return []MonitorGeom{{Name: "default", Width: screenW, Height: screenH, Primary: true}}, nil
	}
	out, err := monitorList(x, root, true)
	if err != nil || len(out) == 0 {
		return []MonitorGeom{{Name: "default", Width: screenW, Height: screenH, Primary: true}}, nil
	}
	return out, nil
}

// monitorList is RandR 1.5 GetMonitors (randr.Init must have run), in the
// order Monitors returns. named resolves each name, one round trip apiece.
func monitorList(x *xgb.Conn, root xproto.Window, named bool) ([]MonitorGeom, error) {
	reply, err := randr.GetMonitors(x, root, true).Reply()
	if err != nil {
		return nil, err
	}
	out := make([]MonitorGeom, 0, len(reply.Monitors))
	for _, m := range reply.Monitors {
		g := MonitorGeom{X: int(m.X), Y: int(m.Y), Width: int(m.Width), Height: int(m.Height), Primary: m.Primary}
		if named {
			g.Name = atomName(x, m.Name)
		}
		out = append(out, g)
	}
	return out, nil
}

// atomName resolves an X11 atom to its string name via a GetAtomName round
// trip. There is no shared atomName helper in this package — Task 8 dropped
// the equivalent for cursor names once xgb started decoding
// GetCursorImageAndNameReply.Name to a Go string directly, so it never needed
// one. RandR's MonitorInfo.Name is still atom-valued, so this query is
// resolved locally here. Returns "" on error or for the null atom.
func atomName(x *xgb.Conn, atom xproto.Atom) string {
	if atom == 0 {
		return ""
	}
	reply, err := xproto.GetAtomName(x, atom).Reply()
	if err != nil || reply == nil {
		return ""
	}
	return reply.Name
}
