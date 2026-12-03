package unifi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func uploadedDevices(t *testing.T, body map[string]json.RawMessage) map[string]map[string]json.RawMessage {
	t.Helper()
	var devs []map[string]json.RawMessage
	if err := json.Unmarshal(body["devices"], &devs); err != nil {
		t.Fatal(err)
	}
	out := map[string]map[string]json.RawMessage{}
	for _, d := range devs {
		var id string
		_ = json.Unmarshal(d["unifiDeviceId"], &id)
		out[id] = d
	}
	return out
}

// End to end: a topology-advertised collector uploads the switch's PoE ports on
// the legacy device row next to the companion; the 404 device omits the key.
func TestRunOnceUploadsPoePortsWithTheCompanion(t *testing.T) {
	f := loadControllerFixture(t)
	controller := fixtureController(t, f, nil)
	defer controller.Close()
	up := &capturedUpload{respond: echoReceipts}
	api := up.server(t, "")
	defer api.Close()
	deps := CollectorDeps{APIBaseURL: func() string { return api.URL }, AgentID: "agent-1", HTTP: api.Client(), StateDir: t.TempDir()}
	cfg := CollectorConfig{CollectorID: "c1", ControllerURL: controller.URL, APIKey: "k", PollIntervalSeconds: 300,
		AcceptedUnifiTopologyVersions: []int{1}, TopologyProducerEpoch: "epoch-1", TopologySourceIdentity: "org:site:unifi:dev:c1"}
	if err := RunOnce(context.Background(), deps, cfg, controller.Client()); err != nil {
		t.Fatal(err)
	}
	body := up.bodies[0]
	if _, ok := body["topologyV1"]; !ok {
		t.Fatal("expected a topologyV1 companion")
	}
	devs := uploadedDevices(t, body)
	want := `[{"port_idx":1,"up":true,"link_speed_mbps":1000,"poe_standard":"802.3at","poe_type":2,"poe_enabled":true,"poe_state":"UP"}]`
	if got := string(devs["dev-switch-1"]["poePorts"]); got != want {
		t.Fatalf("switch poePorts = %s", got)
	}
	if v, ok := devs["dev-ap-1"]["poePorts"]; ok {
		t.Fatalf("404 device must omit poePorts, got %s", v)
	}
}

// Without a topology companion the server cannot know a detail window ran, and
// treats an absent poePorts as "no PoE" (NULL). Partial PoE would then blank
// every unvisited device, so no device carries PoE in a companion-less upload.
func TestUploadWithoutCompanionCarriesNoPoe(t *testing.T) {
	p := telemetryPayload{Devices: toUploadDevices([]Device{
		{ID: "a", PoePorts: []PoePort{{PortIdx: 1, PoeState: "UP"}}},
		{ID: "b", PoePorts: []PoePort{}},
		{ID: "c"},
	})}
	dropPoeWithoutCompanion(&p)
	for _, d := range p.Devices {
		if d.PoePorts != nil {
			t.Fatalf("device %s kept PoE without a companion", d.UnifiDeviceID)
		}
	}
	for name, p := range map[string]telemetryPayload{
		"v1": {Devices: toUploadDevices([]Device{{ID: "a", PoePorts: []PoePort{{PortIdx: 1}}}}), TopologyV1: &TopologyV1{}},
		"v2": {Devices: toUploadDevices([]Device{{ID: "a", PoePorts: []PoePort{{PortIdx: 1}}}}), TopologyV2: &TopologyV2{}},
	} {
		dropPoeWithoutCompanion(&p)
		if p.Devices[0].PoePorts == nil {
			t.Fatalf("with a %s companion, PoE must be kept", name)
		}
	}
}

// Two controller sites both report a device with the same controller id. Each
// device row must get its own site's PoE, and the Wi-Fi (v2) detail path must
// attach PoE too.
func TestPollAttachesPoePerSiteAndOnTheWifiPath(t *testing.T) {
	detail := func(std string) string {
		return `{"id":"dup","interfaces":{"ports":[{"idx":1,"state":"UP","speedMbps":1000,"poe":{"standard":"` + std + `","type":2,"enabled":true,"state":"UP"}}]}}`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case integ + "/sites":
			_, _ = w.Write([]byte(`{"data":[{"id":"s1"},{"id":"s2"}]}`))
		case integ + "/sites/s1/devices", integ + "/sites/s2/devices":
			_, _ = w.Write([]byte(`{"data":[{"id":"dup","macAddress":"02:00:00:00:00:01","features":["switching"],"interfaces":["ports"]}]}`))
		case integ + "/sites/s1/devices/dup":
			_, _ = w.Write([]byte(detail("802.3af")))
		case integ + "/sites/s2/devices/dup":
			_, _ = w.Write([]byte(detail("802.3bt")))
		default:
			_, _ = w.Write([]byte(`{"data":[]}`))
		}
	}))
	defer srv.Close()
	for _, wifi := range []bool{false, true} {
		snap, _ := NewAPIClient(srv.URL, "k", srv.Client()).PollWith(context.Background(), PollOptions{DetailBudget: 8, Wifi: wifi})
		if len(snap.Devices) != 2 {
			t.Fatalf("wifi=%v: devices = %d", wifi, len(snap.Devices))
		}
		got := map[string]string{}
		for _, d := range snap.Devices {
			if len(d.PoePorts) != 1 {
				t.Fatalf("wifi=%v: %s/%s poe = %+v", wifi, d.SiteID, d.ID, d.PoePorts)
			}
			got[d.SiteID] = d.PoePorts[0].PoeStandard
		}
		if got["s1"] != "802.3af" || got["s2"] != "802.3bt" {
			t.Fatalf("wifi=%v: PoE attached to the wrong site's device: %v", wifi, got)
		}
	}
}
