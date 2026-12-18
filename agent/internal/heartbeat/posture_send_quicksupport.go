//go:build quicksupport

package heartbeat

import "sync"

var postureUnavailableOnce sync.Once

// sendManagementPosture in the Quick Support build sends nothing. That build
// leaves the management posture scan and its signature list out (#14466), so
// there is no scan to run, and an empty report would read on the server as a
// scan that found no management or security software. Nothing is sent, so the
// device shows no posture at all rather than a false one.
func (h *Heartbeat) sendManagementPosture() {
	postureUnavailableOnce.Do(func() {
		log.Info("management posture detection is not available in this build; no posture report is sent")
	})
}
