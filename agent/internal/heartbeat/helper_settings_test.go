package heartbeat

import (
	"encoding/json"
	"testing"
)

// #13016: the heartbeat's helperSettings decode into the settings handed to
// the Assist manager with every policy value intact.
func TestHelperSettingsFromResponse_CarriesPolicyValues(t *testing.T) {
	var resp HeartbeatResponse
	body := `{"helperSettings":{"enabled":true,"showOpenPortal":false,"showDeviceInfo":false,"showRequestSupport":true,"portalUrl":"https://portal.example.test"}}`
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	got := helperSettingsFromResponse(resp.HelperSettings)
	if !got.Enabled || got.ShowOpenPortal || got.ShowDeviceInfo || !got.ShowRequestSupport {
		t.Fatalf("flags lost: %+v", got)
	}
	if got.PortalUrl != "https://portal.example.test" {
		t.Fatalf("portalUrl = %q", got.PortalUrl)
	}
}
