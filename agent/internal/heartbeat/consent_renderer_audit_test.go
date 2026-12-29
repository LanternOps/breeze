package heartbeat

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #12796 item 1: the consent audit row records which renderer showed the
// prompt. The API declares result.consentRenderer, but its desk-* result object
// is .strict(), so an API that predates the field drops the WHOLE consent
// result. The agent therefore sends it only to a server that advertised
// consentRendererCapability on the connection current when the result is
// built.

func accepts(ok bool) func() bool { return func() bool { return ok } }

func TestConsentRendererCapabilityConstant(t *testing.T) {
	// Pinned to AGENT_WS_CAPABILITIES in apps/api/src/routes/agentWs.ts.
	if consentRendererCapability != "consent_renderer" {
		t.Fatalf("got %q, want consent_renderer", consentRendererCapability)
	}
}

func TestConsentMarkerFieldsCarriesEachRenderer(t *testing.T) {
	for _, renderer := range []string{consentRendererAssist, consentRendererNative} {
		t.Run(renderer, func(t *testing.T) {
			v := consentVerdict{proceed: true, reason: consentReasonUser, outcome: ipc.ConsentOutcomeGranted, renderer: renderer, rendererAccepted: accepts(true)}
			got := consentMarkerFields(v)
			if got["consentRenderer"] != renderer {
				t.Fatalf("consentRenderer = %v, want %q (fields %v)", got["consentRenderer"], renderer, got)
			}
		})
	}
}

func TestConsentMarkerFieldsOmitsAnEmptyRenderer(t *testing.T) {
	// Nothing was sent (no helper), or the server cannot read the field.
	got := consentMarkerFields(consentVerdict{outcome: ipc.ConsentOutcomeUnavailable, detail: "no_helper"})
	if _, ok := got["consentRenderer"]; ok {
		t.Fatalf("an empty renderer must not reach the wire: %v", got)
	}
}

func TestConsentRendererOnlyForAServerThatAdvertisedIt(t *testing.T) {
	v := consentVerdict{outcome: ipc.ConsentOutcomeGranted, renderer: consentRendererAssist}
	if _, ok := consentMarkerFields(v)["consentRenderer"]; ok {
		t.Fatal("no capability probe: renderer must not be sent")
	}
	v.rendererAccepted = accepts(false)
	if _, ok := consentMarkerFields(v)["consentRenderer"]; ok {
		t.Fatal("old server: renderer must not be sent")
	}
}

// The prompt can stay open for its whole countdown. A reconnect meanwhile can
// land on an API without the field, so the capability is asked when the
// result is built, not when the gate decided.
func TestConsentRendererAskedWhenTheResultIsBuilt(t *testing.T) {
	accepted := true
	v := consentVerdict{proceed: true, reason: consentReasonUser, outcome: ipc.ConsentOutcomeGranted,
		renderer: consentRendererAssist, rendererAccepted: func() bool { return accepted }}
	if consentMarkerFields(v)["consentRenderer"] != consentRendererAssist {
		t.Fatal("capability present: renderer must be sent")
	}
	accepted = false // reconnected to a server that did not advertise it
	if _, ok := consentMarkerFields(v)["consentRenderer"]; ok {
		t.Fatal("capability gone since the prompt: renderer must not be sent")
	}
	denied := consentDeniedResult("sess-1", v, 5)
	if strings.Contains(denied.Stdout, "consentRenderer") {
		t.Fatalf("denied result after reconnect: %s", denied.Stdout)
	}
}

func TestConsentRendererGateIsClosedWithoutAConnection(t *testing.T) {
	h := &Heartbeat{}
	if h.serverAcceptsConsentRenderer() {
		t.Fatal("no websocket connection means no advertised capability")
	}
}

func TestConsentResultsCarryTheRenderer(t *testing.T) {
	v := consentVerdict{proceed: false, reason: consentReasonUser, outcome: ipc.ConsentOutcomeDenied, renderer: consentRendererAssist, rendererAccepted: accepts(true)}
	denied := consentDeniedResult("sess-1", v, 5)
	var deniedData map[string]any
	if err := json.Unmarshal([]byte(denied.Stdout), &deniedData); err != nil {
		t.Fatal(err)
	}
	if deniedData["consentRenderer"] != consentRendererAssist {
		t.Fatalf("denied result: %v", deniedData)
	}

	granted := directStartResult("sess-1", "v=0", &ipc.DesktopPrompt{Mode: "consent"},
		consentVerdict{proceed: true, reason: consentReasonUser, outcome: ipc.ConsentOutcomeGranted, renderer: consentRendererNative, rendererAccepted: accepts(true)}, 5)
	var grantedData map[string]any
	if err := json.Unmarshal([]byte(granted.Stdout), &grantedData); err != nil {
		t.Fatal(err)
	}
	if grantedData["consentRenderer"] != consentRendererNative {
		t.Fatalf("granted result: %v", grantedData)
	}
}

func TestConsentBindingLostKeepsTheRenderer(t *testing.T) {
	v := consentBindingLost(consentVerdict{proceed: true, outcome: ipc.ConsentOutcomeGranted, renderer: consentRendererAssist}, "desktop_changed")
	if v.renderer != consentRendererAssist {
		t.Fatalf("renderer = %q after a lost binding", v.renderer)
	}
}
