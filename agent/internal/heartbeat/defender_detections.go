package heartbeat

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/security"
)

// defenderDetectionsInterval is how often Defender's detection list is read.
// Each read starts PowerShell, so it runs less often than the security status.
const defenderDetectionsInterval = 15 * time.Minute

var getDefenderDetections = security.GetDefenderDetections

// defenderUploadState remembers the list the server last accepted. It is not
// kept across a restart: the API recognizes a repeated list.
type defenderUploadState struct {
	mu       sync.Mutex
	accepted [sha256.Size]byte
	sent     bool
}

// sendDefenderDetections uploads Microsoft Defender's detection list when it
// differs from the last one the server accepted (#3695).
func (h *Heartbeat) sendDefenderDetections() {
	// One pass at a time: a slow PowerShell must not pile up.
	if !h.defenderUpload.mu.TryLock() {
		return
	}
	defer h.defenderUpload.mu.Unlock()

	detections, err := getDefenderDetections()
	if err != nil {
		if !errors.Is(err, security.ErrNotSupported) {
			log.Warn("failed to read Defender detections", "error", err.Error())
		}
		return
	}
	// An empty list carries no news: Defender drops old entries by itself, and
	// the API keeps the rows it has.
	if len(detections) == 0 {
		return
	}
	payload := map[string]any{"detections": detections}
	encoded, err := json.Marshal(payload)
	if err != nil {
		log.Error("failed to encode Defender detections", "error", err.Error())
		return
	}
	sum := sha256.Sum256(encoded)
	if h.defenderUpload.sent && h.defenderUpload.accepted == sum {
		return
	}
	if err := h.sendInventoryData("security/detections", payload, fmt.Sprintf("Defender detections (%d)", len(detections))); err != nil {
		return // sendInventoryData logged it; the next pass sends the list again
	}
	h.defenderUpload.accepted, h.defenderUpload.sent = sum, true
}
