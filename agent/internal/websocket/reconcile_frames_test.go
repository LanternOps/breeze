package websocket

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The same files are read by packages/shared/src/validators/commandReconcile.test.ts.
func reconcileFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "reconcile", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func asMap(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestFixturesRoundTrip(t *testing.T) {
	frames := map[string]any{
		"hello":   &ReconcileHello{},
		"request": &ReconcileRequest{},
		"answer":  &ReconcileAnswer{},
		"resend":  &Command{},
	}
	for name, frame := range frames {
		t.Run(name, func(t *testing.T) {
			data := reconcileFixture(t, name)
			dec := json.NewDecoder(bytes.NewReader(data))
			dec.DisallowUnknownFields()
			if err := dec.Decode(frame); err != nil {
				t.Fatalf("decode: %v", err)
			}
			out, err := json.Marshal(frame)
			if err != nil {
				t.Fatal(err)
			}
			if got, want := asMap(t, out), asMap(t, data); !reflect.DeepEqual(got, want) {
				t.Fatalf("round trip = %v, want %v", got, want)
			}
		})
	}
}

func TestReconcileFrameTypesMatchFixtures(t *testing.T) {
	for name, want := range map[string]string{
		"hello":   ReconcileHelloType,
		"request": ReconcileRequestType,
		"answer":  ReconcileAnswerType,
	} {
		if got := asMap(t, reconcileFixture(t, name))["type"]; got != want {
			t.Errorf("%s fixture type = %v, constant = %q", name, got, want)
		}
	}
}

func TestReconcileConstantsMatchFixture(t *testing.T) {
	got, err := json.Marshal(map[string]any{
		"capability":    CommandReconcileCapability,
		"sessionHeader": AgentSessionHeader,
		"protocol":      ReconcileProtocol,
		"states": []ReconcileState{
			ReconcileRunning, ReconcileFinished, ReconcileNeverAccepted, ReconcileIndeterminate,
		},
		"limits": map[string]any{
			"commandsPerRequest":      ReconcileCommandsPerRequest,
			"requestsPerWindow":       ReconcileRequestsPerWindow,
			"requestWindowMs":         ReconcileRequestWindow.Milliseconds(),
			"answerTtlMs":             ReconcileAnswerTTL.Milliseconds(),
			"inFlightWindowMs":        ReconcileInFlightWindow.Milliseconds(),
			"lostHeartbeatAskAfterMs": ReconcileLostHeartbeatAskAfter.Milliseconds(),
			"lineageSessions":         ReconcileLineageSessions,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if g, w := asMap(t, got), asMap(t, reconcileFixture(t, "constants")); !reflect.DeepEqual(g, w) {
		t.Fatalf("constants = %v, want %v", g, w)
	}
}

// Any frame with a non-empty id is run as a command, and encoding/json matches
// names without regard to case, so no reconcile frame may have such a field.
func TestNoReconcileFrameHasAnIDField(t *testing.T) {
	for name, frame := range map[string]any{
		"hello": ReconcileHello{}, "request": ReconcileRequest{}, "answer": ReconcileAnswer{},
	} {
		typ := reflect.TypeOf(frame)
		for field := range typ.Fields() {
			tag, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			if strings.EqualFold(field.Name, "id") || strings.EqualFold(tag, "id") {
				t.Errorf("%s has field %s (json %q)", typ.Name(), field.Name, tag)
			}
		}
		for key := range asMap(t, reconcileFixture(t, name)) {
			if strings.EqualFold(key, "id") {
				t.Errorf("%s fixture has key %q", name, key)
			}
		}
	}
}

// The read loop itself: a request is never handed to the command handler, and
// a re-send is, with the request it is bound to.
func TestReadLoopRunsOnlyTheResendAsACommand(t *testing.T) {
	received := make(chan Command, 4)
	srv := newTestServer(t, func(conn *websocket.Conn) {
		defer func() { _ = conn.Close() }()
		for _, name := range []string{"request", "resend"} {
			if err := conn.WriteMessage(websocket.TextMessage, reconcileFixture(t, name)); err != nil {
				t.Errorf("write %s: %v", name, err)
				return
			}
		}
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	})
	defer srv.Close()

	c := newTestClient(srv.URL, func(cmd Command) CommandResult {
		received <- cmd
		return CommandResult{Status: "completed"}
	})
	go c.Start()
	defer c.Stop()

	var want Command
	if err := json.Unmarshal(reconcileFixture(t, "resend"), &want); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-received:
		got.Reconcile = nil // of the connection, not of the frame
		if !reflect.DeepEqual(got, want) || got.RedeliveryOf == "" {
			t.Fatalf("command = %+v, want the re-send %+v", got, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the re-send never reached the command handler")
	}
	// Commands run on their own goroutines, so allow one for the request.
	select {
	case got := <-received:
		t.Fatalf("a reconcile frame ran as a command: %+v", got)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestOrdinaryCommandOmitsRedeliveryOf(t *testing.T) {
	out, err := json.Marshal(Command{ID: "a", Type: "b"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := asMap(t, out)["redeliveryOf"]; ok {
		t.Fatalf("frame = %s, want no redeliveryOf", out)
	}
}

// The server refuses a missing or null list.
func TestEmptyListsAreSentAsEmptyArrays(t *testing.T) {
	for want, frame := range map[string]any{
		`"answers":[]`: ReconcileAnswer{Answers: []ReconcileAnswerItem{}},
		`"lineage":[]`: ReconcileHello{Lineage: []string{}},
	} {
		out, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(out), want) {
			t.Errorf("frame = %s, want %s", out, want)
		}
	}
}
