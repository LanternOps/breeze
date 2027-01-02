package heartbeat

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

func TestNormalizeDesktopInputEventKeyNames(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name, key, want string
		refused         bool
	}{
		{name: "space", key: " ", want: " "},
		{name: "tab", key: "\t", want: "\t"},
		{name: "no-break space", key: "\u00a0", want: "\u00a0"},
		{name: "ideographic space", key: "\u3000", want: "\u3000"},
		{name: "letter", key: "a", want: "a"},
		{name: "capital letter", key: "A", want: "A"},
		{name: "name", key: "Enter", want: "Enter"},
		{name: "name between blanks", key: " enter ", want: "enter"},
		{name: "longest name", key: strings.Repeat("a", maxDesktopKeyBytes), want: strings.Repeat("a", maxDesktopKeyBytes)},
		// Passed on, and refused by the platform handler as an unknown key.
		{name: "control character that is no key", key: "\x00", want: "\x00"},
		{name: "empty", key: "", refused: true},
		{name: "several spaces", key: "  ", refused: true},
		{name: "several kinds of blank", key: " \t\u00a0", refused: true},
		{name: "line feed", key: "\n", refused: true},
		{name: "carriage return", key: "\r", refused: true},
		{name: "too long", key: strings.Repeat("a", maxDesktopKeyBytes+1), refused: true},
	}
	for _, tt := range tests {
		for _, eventType := range []string{"key_press", "key_down", "key_up"} {
			t.Run(tt.name+"/"+eventType, func(t *testing.T) {
				event, err := normalizeDesktopInputEvent(map[string]any{"type": eventType, "key": tt.key})
				if tt.refused {
					if err == nil {
						t.Fatalf("key %q was accepted as %q", tt.key, event.Key)
					}
					return
				}
				if err != nil {
					t.Fatalf("key %q was refused: %v", tt.key, err)
				}
				if event.Key != tt.want {
					t.Fatalf("key %q became %q, want %q", tt.key, event.Key, tt.want)
				}
			})
		}
	}
}

// Also where the key does not matter, a blank name of several characters is
// refused rather than dropped.
func TestNormalizeDesktopInputEventRefusesABlankKeyOnAMouseEvent(t *testing.T) {
	t.Parallel()

	if event, err := normalizeDesktopInputEvent(map[string]any{"type": "mouse_move", "key": "  "}); err == nil {
		t.Fatalf("accepted as %+v", event)
	}
}

// injectionRecorder stands in for the platform's input handler.
type injectionRecorder struct {
	desktop.InputHandler
	mu    sync.Mutex
	calls []string
}

func (r *injectionRecorder) HandleEvent(ev desktop.InputEvent) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	call := ev.Type + ":" + ev.Key + ev.Button
	if len(ev.Modifiers) > 0 {
		call += ":" + strings.Join(ev.Modifiers, "+")
	}
	r.calls = append(r.calls, call)
	return nil
}

func (r *injectionRecorder) snapshot() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.calls)
}

// startRecordedStream starts a real stream whose input goes to a recorder.
func startRecordedStream(t *testing.T, mgr *desktop.WsSessionManager, id string) *injectionRecorder {
	t.Helper()
	rec := &injectionRecorder{}
	_, _, stream, err := mgr.StartSession(id, 0, desktop.DefaultStreamConfig(), testStreamLease(time.Hour),
		func(string, []byte) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	setUnexportedField(t, stream, "inputHandler", desktop.InputHandler(desktop.NewSafeInput(rec, id)))
	t.Cleanup(func() { mgr.StopSession(id) })
	return rec
}

// The WebSocket half of the check in input_keyname_test.go (package desktop):
// the same file of events gives the same key presses as over WebRTC.
func TestPasteTextKeepsSpacesOverTheWebSocket(t *testing.T) {
	raw, err := os.ReadFile("../remote/desktop/testdata/paste_text_events.json")
	if err != nil {
		t.Fatal(err)
	}
	var events []map[string]any
	if err := json.Unmarshal(raw, &events); err != nil {
		t.Fatal(err)
	}
	h := &Heartbeat{wsDesktopMgr: newTestStreamManager()}
	rec := startRecordedStream(t, h.wsDesktopMgr, streamSessionID)

	for i, event := range events {
		result := handleDesktopInput(h, Command{
			Type:    tools.CmdDesktopInput,
			Payload: map[string]any{"sessionId": streamSessionID, "event": event},
		})
		if result.Status != "completed" {
			t.Errorf("event %d (%v): %s %s", i, event, result.Status, result.Error)
		}
	}
	want := []string{"key_press:a", "key_press: ", "key_press:b", "key_press: ", "key_press: ", "key_press:c"}
	if got := rec.snapshot(); !slices.Equal(got, want) {
		t.Fatalf("injected %q, want %q", got, want)
	}
}
