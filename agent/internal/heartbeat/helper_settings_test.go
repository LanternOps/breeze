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

func TestHelperSettingsFromResponse_CarriesAssistFields(t *testing.T) {
	var resp HeartbeatResponse
	body := `{"helperSettings":{"enabled":true,"assistantEnabled":false,"firstTab":"requests","firstRunNotice":true,"customLinks":[{"label":"Status","url":"https://status.example.test"}]}}`
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	got := helperSettingsFromResponse(resp.HelperSettings)
	if got.AssistantEnabled == nil || *got.AssistantEnabled {
		t.Fatalf("assistantEnabled = %v, want false", got.AssistantEnabled)
	}
	if got.FirstTab != "requests" || !got.FirstRunNotice || len(got.CustomLinks) != 1 || got.CustomLinks[0].URL != "https://status.example.test" {
		t.Fatalf("assist fields lost: %+v", got)
	}
}

// An agent that predates a field still decodes the rest of the beat: unknown
// keys inside helperSettings are ignored, never an error.
func TestHelperSettings_UnknownFieldsIgnored(t *testing.T) {
	var resp HeartbeatResponse
	body := `{"helperEnabled":true,"helperSettings":{"enabled":true,"showDeviceInfo":false,"someFutureField":{"x":[1,2]},"assistantEnabled":true}}`
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatalf("decode with an unknown field: %v", err)
	}
	if resp.HelperSettings == nil || !resp.HelperSettings.Enabled || resp.HelperSettings.ShowDeviceInfo {
		t.Fatalf("known fields lost: %+v", resp.HelperSettings)
	}
}
