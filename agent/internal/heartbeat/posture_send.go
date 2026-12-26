//go:build !quicksupport

package heartbeat

import (
	"fmt"

	"github.com/breeze-rmm/agent/internal/mgmtdetect"
)

func (h *Heartbeat) sendManagementPosture() {
	posture := mgmtdetect.CollectPosture()
	total := 0
	for _, dets := range posture.Categories {
		total += len(dets)
	}
	_ = h.sendInventoryData("management/posture", posture, fmt.Sprintf("management posture (%d detections)", total))
}
