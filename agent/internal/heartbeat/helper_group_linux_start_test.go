//go:build linux

package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// The agent creates no helper session broker when it starts while a display
// socket exists (it is then not headless) and user_helper_enabled is off.
// Breeze group membership must still be reconciled in that case: otherwise an
// agent started on a running desktop never adds a graphical user, never
// removes a deleted account and never reports a refused session, until it is
// next started with no display socket present.
func TestLinuxIPCGroupReconcilerStartsWithoutSessionBroker(t *testing.T) {
	for _, tc := range []struct {
		name   string
		broker bool
	}{
		{"no session broker (agent started on a running desktop)", false},
		{"session broker (agent started headless)", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := make(chan struct{}, 8)
			orig := hostIPCGroupReconcile
			hostIPCGroupReconcile = func() (sessionbroker.IPCGroupReconcileResult, error) {
				select {
				case called <- struct{}{}:
				default:
				}
				return sessionbroker.IPCGroupReconcileResult{}, nil
			}
			t.Cleanup(func() { hostIPCGroupReconcile = orig })

			h := &Heartbeat{stopChan: make(chan struct{}), sessionCol: collectors.NewSessionCollector()}
			if tc.broker {
				h.sessionBroker = sessionbroker.New(t.TempDir()+"/agent.sock", nil)
			}
			defer close(h.stopChan)

			h.startSessionServices()
			select {
			case <-called:
			case <-time.After(2 * time.Second):
				t.Fatalf("the breeze group was not reconciled at start (session broker present: %v)", tc.broker)
			}
		})
	}
}
