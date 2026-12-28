package heartbeat

import (
	"bytes"
	"encoding/json"
)

// decommissionedRefusalMessage is the API's answer to a request from a removed
// device once its uninstall drain is over (apps/api agentAuthRejection.ts,
// `decommissioned`), served as {"error": "...", "message": "..."}.
const decommissionedRefusalMessage = "Device has been decommissioned"

// decommissionedRefusalMaxBody bounds how much of a 403 body is read to tell
// the refusal apart. The refusal is well under it.
const decommissionedRefusalMaxBody = 1024

// isDecommissionedRefusal reports whether a 403 body says the device was
// decommissioned (#12714). Other 403s (quarantine, a parked device, the drain's
// own narrowing) are not: quarantine must lift at once on approval, and the
// others have their own handling.
func isDecommissionedRefusal(body []byte) bool {
	if !bytes.Contains(body, []byte(decommissionedRefusalMessage)) {
		return false
	}
	var parsed struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &parsed) != nil {
		return false
	}
	return parsed.Error == decommissionedRefusalMessage
}
