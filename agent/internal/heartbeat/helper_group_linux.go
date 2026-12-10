//go:build linux

package heartbeat

import (
	"context"

	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// hostIPCGroupReconcile is the reconcile the loop runs; tests replace it.
var hostIPCGroupReconcile = sessionbroker.ReconcileIPCGroupMembersOnHost

// startLinuxIPCGroupReconciler keeps the breeze group in line with the
// accounts systemd-logind reports with a graphical user session
// (sessionbroker.ReconcileLinuxIPCGroupMembers), so their desktop helper can
// reach the 0660 root:breeze IPC socket and the group-readable helper token
// file. It reconciles at start and on every login or logout the session
// collector reports. The installer adds nobody; this is the only place Linux
// membership is decided. Call it before the session collector starts.
func (h *Heartbeat) startLinuxIPCGroupReconciler() {
	loop := newLinuxIPCGroupLoop(hostIPCGroupReconcile)
	if h.sessionCol != nil {
		h.sessionCol.SetEventObserver(loop.notify)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		<-h.stopChan
		cancel()
	}()
	go loop.run(ctx)
}
