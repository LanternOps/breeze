package heartbeat

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors"
	"github.com/breeze-rmm/agent/internal/config"
)

func TestSendSoftwareInventoryUploadsV2IncompleteEvidenceWithRunningVersion(t *testing.T) {
	received := make(chan collectors.SoftwareInventoryObservationV2, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/api/v1/agents/agent-1/software" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		var report collectors.SoftwareInventoryObservationV2
		if err := json.NewDecoder(r.Body).Decode(&report); err != nil {
			t.Errorf("decode: %v", err)
		}
		received <- report
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", AuthToken: "token", ServerURL: server.URL}, "6.7.8", nil, nil)
	h.softwareObservationFn = func() (collectors.SoftwareInventoryObservationV2, error) {
		return collectors.SoftwareInventoryObservationV2{
			SchemaVersion: 2, ObservationID: "89c5b6c4-e185-4e24-8467-dc17c82b8233",
			CollectorVersion: "6.7.8", ObservedAt: time.Date(2026, 8, 24, 1, 2, 3, 0, time.UTC),
			Completeness:    collectors.SoftwareInventoryPartial,
			ExpectedSources: []string{"one", "two"}, SucceededSources: []string{"one"},
			FailedSources: []collectors.SoftwareSourceFailure{{Source: "two", Code: collectors.SoftwareFailureCommandFailed}},
			Items:         []collectors.SoftwareItem{{Name: "diagnostic"}}, ItemCount: 1,
		}, nil
	}
	h.sendSoftwareInventory()

	select {
	case got := <-received:
		if got.SchemaVersion != 2 || got.CollectorVersion != "6.7.8" || got.Completeness != collectors.SoftwareInventoryPartial || got.ItemCount != 1 {
			t.Fatalf("report=%#v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("software observation was not uploaded")
	}
}

// The report of an API without the `kind` field is strict: one marked row and it refuses all.
func TestSendSoftwareInventoryMarkedRowsOnlyWhenTheServerKnowsThem(t *testing.T) {
	for _, accepted := range []bool{true, false} {
		received := make(chan map[string]any, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var report map[string]any
			_ = json.NewDecoder(r.Body).Decode(&report)
			received <- report
		}))
		h := newFullHeartbeat(t, &config.Config{AgentID: "agent-1", AuthToken: "token", ServerURL: server.URL}, "6.7.8", nil, nil)
		h.softwareItemKindFn = func() bool { return accepted }
		h.softwareObservationFn = func() (collectors.SoftwareInventoryObservationV2, error) {
			return collectors.SoftwareInventoryObservationV2{ItemCount: 2, Items: []collectors.SoftwareItem{
				{Name: "Program"}, {Name: "Instance", Kind: collectors.SoftwareKindSQLServerInstance},
			}}, nil
		}
		h.sendSoftwareInventory()
		report := <-received
		server.Close()
		items := report["items"].([]any)
		want := 1
		if accepted {
			want = 2
		}
		if len(items) != want || report["itemCount"] != float64(want) {
			t.Fatalf("accepted=%v: report=%v", accepted, report)
		}
		if _, marked := items[0].(map[string]any)["kind"]; marked {
			t.Errorf("an ordinary program carries a kind: %v", items[0])
		}
		if accepted && items[1].(map[string]any)["kind"] != "sql_server_instance" {
			t.Errorf("instance row = %v", items[1])
		}
	}
}

func TestSoftwareItemKindNeedsTheServersWord(t *testing.T) {
	if softwareItemKindCapability != "software_item_kind" {
		t.Errorf("capability = %q, the API advertises software_item_kind", softwareItemKindCapability)
	}
	if (&Heartbeat{}).serverAcceptsSoftwareItemKind() {
		t.Error("accepted without a connection")
	}
}
