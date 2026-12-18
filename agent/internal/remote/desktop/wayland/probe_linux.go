//go:build linux

package wayland

import (
	"context"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

// sessionBusHasRemoteDesktop reports whether this process's session bus
// exposes the RemoteDesktop portal. The helper is already on that bus, so
// the check is an introspect and does not show a dialog.
func sessionBusHasRemoteDesktop(ctx context.Context) (bool, error) {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return false, err
	}
	defer func() { _ = conn.Close() }()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	obj := conn.Object("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop")
	var xml string
	if err := obj.CallWithContext(ctx, "org.freedesktop.DBus.Introspectable.Introspect", 0).Store(&xml); err != nil {
		return false, err
	}
	return strings.Contains(xml, "org.freedesktop.portal.RemoteDesktop"), nil
}
