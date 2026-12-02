package unifi

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func loadPoeFixture(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "poe_switch_detail.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Detail json.RawMessage `json:"detail"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f.Detail
}

func ptrBool(v bool) *bool  { return &v }
func ptrInt(v int) *int     { return &v }
func ptrI64(v int64) *int64 { return &v }

func jsonString(t *testing.T, v any) string { return string(mustJSON(t, v)) }

// The real-controller capture (#7271): RJ45 ports carry poe.{standard,type,
// enabled,state}; the SFP28 port carries none and is not a PoE port.
func TestParseDetailReadsPoeFromRealControllerFixture(t *testing.T) {
	row, poe, err := parseDetail("dev-switch-poe", loadPoeFixture(t))
	if err != nil {
		t.Fatalf("real-controller detail must decode (poe.type is an integer there): %v", err)
	}
	want := []PoePort{
		{PortIdx: 3, Up: ptrBool(true), LinkSpeedMbps: ptrI64(100), PoeStandard: "802.3bt", PoeType: ptrInt(4), PoeEnabled: ptrBool(true), PoeState: "UP"},
		{PortIdx: 8, Up: ptrBool(true), LinkSpeedMbps: ptrI64(1000), PoeStandard: "802.3bt", PoeType: ptrInt(4), PoeEnabled: ptrBool(false), PoeState: "DOWN"},
	}
	if !reflect.DeepEqual(poe, want) {
		t.Fatalf("poe ports\n got  %s\n want %s", jsonString(t, poe), jsonString(t, want))
	}
	// The topology row is unchanged by PoE: all three ports, poeMode stays null
	// (the Integration API reports no PoE *mode*).
	if len(row.Ports) != 3 {
		t.Fatalf("topology ports = %+v", row.Ports)
	}
	for _, p := range row.Ports {
		if p.PoeMode != nil {
			t.Fatalf("port %d poeMode must stay null, got %q", p.PortIndex, *p.PoeMode)
		}
	}
}

// The OpenAPI document types poe.type as a string enum "1".."4" while the
// controller sends a JSON integer; both must decode, and an unreadable value
// drops only that field, never the port or the detail.
func TestPoeTypeDecodesIntegerOrString(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want *int
	}{
		{"integer", `4`, ptrInt(4)},
		{"string", `"3"`, ptrInt(3)},
		{"padded string", `" 2 "`, ptrInt(2)},
		{"null", `null`, nil},
		{"absent", ``, nil},
		{"non-numeric string", `"bt"`, nil},
		{"fraction", `2.5`, nil},
		{"negative", `-1`, nil},
		{"huge", `99999999999`, nil},
		{"object", `{}`, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			poeObj := `{"standard":"802.3at","enabled":true,"state":"UP"}`
			if tc.raw != "" {
				poeObj = `{"standard":"802.3at","type":` + tc.raw + `,"enabled":true,"state":"UP"}`
			}
			body := `{"id":"d","interfaces":{"ports":[{"idx":1,"state":"UP","speedMbps":1000,"poe":` + poeObj + `}]}}`
			row, poe, err := parseDetail("d", []byte(body))
			if err != nil {
				t.Fatalf("detail must still decode: %v", err)
			}
			if len(row.Ports) != 1 || len(poe) != 1 {
				t.Fatalf("port dropped: row=%+v poe=%+v", row.Ports, poe)
			}
			if !reflect.DeepEqual(poe[0].PoeType, tc.want) {
				t.Fatalf("poe type = %s, want %s", jsonString(t, poe[0].PoeType), jsonString(t, tc.want))
			}
			if poe[0].PoeStandard != "802.3at" || poe[0].PoeState != "UP" || poe[0].PoeEnabled == nil || !*poe[0].PoeEnabled {
				t.Fatalf("other poe fields lost: %+v", poe[0])
			}
		})
	}
}

// Only the fields the controller sent are reported: no invented power figure,
// no default enabled flag, and a malformed poe object costs only its own data.
func TestPoeFieldsAreNeverInvented(t *testing.T) {
	long := strings.Repeat("x", 65)
	body := `{"id":"d","interfaces":{"ports":[
		{"idx":2,"state":"DOWN","poe":{}},
		{"idx":4,"state":"UP","speedMbps":1000,"poe":"broken"},
		{"idx":5,"state":"UP","poe":{"standard":"` + long + `","enabled":"yes","state":"up"}}
	]}}`
	row, poe, err := parseDetail("d", []byte(body))
	if err != nil {
		t.Fatal(err)
	}
	if len(row.Ports) != 3 {
		t.Fatalf("a malformed poe object must not drop the port from topology: %+v", row.Ports)
	}
	want := []PoePort{
		{PortIdx: 2, Up: ptrBool(false)},
		{PortIdx: 5, Up: ptrBool(true), PoeState: "UP"},
	}
	if !reflect.DeepEqual(poe, want) {
		t.Fatalf("poe = %s", jsonString(t, poe))
	}
	if got := jsonString(t, poe[0]); got != `{"port_idx":2,"up":false}` {
		t.Fatalf("uncollected poe fields must be omitted on the wire, got %s", got)
	}
}

// PollWith attaches PoE to the device whose detail was read this poll; a device
// whose detail was not read carries nil (not observed), never an empty list.
func TestPollAttachesPoePortsFromTheDetailWindow(t *testing.T) {
	f := loadControllerFixture(t)
	srv := fixtureController(t, f, nil)
	defer srv.Close()
	snap, err := NewAPIClient(srv.URL, "k", srv.Client()).PollWith(context.Background(), PollOptions{DetailBudget: 8})
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]Device{}
	for _, d := range snap.Devices {
		byID[d.ID] = d
	}
	sw := byID["dev-switch-1"].PoePorts
	if len(sw) != 1 || sw[0].PortIdx != 1 || sw[0].PoeStandard != "802.3at" || sw[0].PoeType == nil || *sw[0].PoeType != 2 || sw[0].PoeState != "UP" {
		t.Fatalf("dev-switch-1 poe = %s", jsonString(t, sw))
	}
	if byID["dev-ap-1"].PoePorts != nil {
		t.Fatalf("a 404 detail must leave PoE unobserved (nil), got %+v", byID["dev-ap-1"].PoePorts)
	}

	snap, err = NewAPIClient(srv.URL, "k", srv.Client()).PollWith(context.Background(), PollOptions{})
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range snap.Devices {
		if d.PoePorts != nil {
			t.Fatalf("no detail budget: %s must carry no PoE, got %+v", d.ID, d.PoePorts)
		}
	}
}

// A device whose detail was read but has no PoE port uploads an explicit []
// (observed: none); an unvisited device omits the key (not observed).
func TestUploadDistinguishesNoPoeFromNotObserved(t *testing.T) {
	out := toUploadDevices([]Device{
		{ID: "visited-none", PoePorts: []PoePort{}},
		{ID: "unvisited"},
		{ID: "visited", PoePorts: []PoePort{{PortIdx: 3, PoeState: "UP"}}},
	})
	var got []map[string]json.RawMessage
	if err := json.Unmarshal(mustJSON(t, out), &got); err != nil {
		t.Fatal(err)
	}
	if v, ok := got[0]["poePorts"]; !ok || string(v) != "[]" {
		t.Fatalf("visited device with no PoE ports must send [], got %s (present=%v)", v, ok)
	}
	if v, ok := got[1]["poePorts"]; ok {
		t.Fatalf("unvisited device must omit poePorts, got %s", v)
	}
	if string(got[2]["poePorts"]) != `[{"port_idx":3,"poe_state":"UP"}]` {
		t.Fatalf("visited = %s", got[2]["poePorts"])
	}
}
