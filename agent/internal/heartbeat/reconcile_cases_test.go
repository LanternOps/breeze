package heartbeat

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// The real store, answerer and intake against the shared cases of
// websocket/testdata/reconcile/answers (see its README), which the simulator's
// model is held to as well.

type reconcileCase struct {
	Spec  string `json:"spec"`
	Why   string `json:"why"`
	Store struct {
		StoreID     string        `json:"storeId"`
		Lineage     []string      `json:"lineage"`
		Degraded    bool          `json:"degraded"`
		DisownFails bool          `json:"disownFails"`
		Commands    []caseCommand `json:"commands"`
	} `json:"store"`
	Request    websocket.ReconcileRequest `json:"request"`
	Answer     websocket.ReconcileAnswer  `json:"answer"`
	Replays    []string                   `json:"replays"`
	StoreAfter []caseCommand              `json:"storeAfter"`
	Then       []struct {
		Command websocket.Command `json:"command"`
		Runs    bool              `json:"runs"`
		Why     string            `json:"why"`
	} `json:"then"`
	Server json.RawMessage `json:"server"` // the server's belief: not the agent's concern
}

type caseCommand struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	State       string `json:"state"`
	DisownedFor string `json:"disownedFor"`
}

func TestSharedReconcileCasesAgainstTheRealStore(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "websocket", "testdata", "reconcile", "answers", "*.json"))
	if err != nil || len(files) < 22 {
		t.Fatalf("%d cases (%v), want all 22", len(files), err)
	}
	frames := 0
	for _, file := range files {
		t.Run(strings.TrimSuffix(filepath.Base(file), ".json"), func(t *testing.T) {
			raw, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var c reconcileCase
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&c); err != nil {
				t.Fatal(err)
			}
			p, api := startReconciling(t, t.TempDir())
			told := api.awaitHello(t, 0)
			for _, cmd := range c.Store.Commands { // after the connect, which replays what is stored
				putCommand(t, p, cmd)
			}
			p.store.degraded.Store(c.Store.Degraded)
			if c.Store.DisownFails {
				p.store.hook(func(call, _ string) error {
					if call == "Disown" {
						return cmdstore.ErrNotDurable
					}
					return nil
				}, nil)
			}

			api.writeFrame(t, c.Request)
			answer := api.awaitAnswer(t, 0, c.Request.RequestID)
			c.Answer.StoreID = told.StoreID // the case's own
			if !reflect.DeepEqual(answer, c.Answer) {
				t.Fatalf("%s: answer %+v, want %+v", c.Why, answer, c.Answer)
			}
			awaitCond(t, "the replays", func() bool {
				api.mu.Lock()
				defer api.mu.Unlock()
				return len(api.wsFrames) >= len(c.Replays)
			})
			<-p.reconciles.replays.Flushed()
			api.mu.Lock()
			for i, frame := range api.wsFrames {
				if len(api.wsFrames) != len(c.Replays) || frame.CommandID != c.Replays[i] {
					t.Fatalf("sent %+v, want the results of %v", api.wsFrames, c.Replays)
				}
			}
			api.mu.Unlock()
			known := map[string]bool{}
			for _, want := range c.StoreAfter {
				known[want.ID] = true
				got, ok := p.store.Lookup(want.ID)
				if !ok || got != (cmdstore.Entry{State: cmdstore.State(want.State), Type: want.Type, DisownedFor: want.DisownedFor}) {
					t.Fatalf("the store has %+v (%v), want %+v", got, ok, want)
				}
			}
			for _, item := range c.Request.Commands {
				if _, ok := p.store.Lookup(item.ID); ok != known[strings.ToLower(item.ID)] {
					t.Fatalf("%s listed: %v, want %v", item.ID, ok, known[strings.ToLower(item.ID)])
				}
			}

			for i, then := range c.Then {
				frames++
				withRunCounter(t, p, then.Command.Type)
				then.Command.AgentSession = p.commandJournal.Session()
				before := p.runs.of(then.Command.ID)
				p.onWSResultHandedOff(p.HandleCommand(then.Command))
				p.drainPool(t)
				if ran := p.runs.of(then.Command.ID) > before; ran != then.Runs {
					t.Fatalf("frame %d (%s): ran %v, want %v", i, then.Why, ran, then.Runs)
				}
			}
		})
	}
	if frames == 0 {
		t.Fatal("no case has a frame after its answer")
	}
}

// putCommand brings one command into the state a case describes.
func putCommand(t *testing.T, p *intakeAgentProcess, cmd caseCommand) {
	t.Helper()
	fail := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	if cmdstore.State(cmd.State) == cmdstore.StateDisowned {
		_, err := p.store.Disown(cmd.ID, cmd.DisownedFor)
		fail(err)
		return
	}
	_, _, err := p.store.Intake(cmd.ID, cmd.Type, "")
	fail(err)
	switch cmdstore.State(cmd.State) {
	case cmdstore.StateFinished:
		mustPut(t, p.resultOutbox, testResult(cmd.ID))
		_, err := p.store.Finish(cmd.ID)
		fail(err)
	case cmdstore.StateAcked:
		fail(p.store.Acked(cmd.ID))
	}
}

// withRunCounter has commands of type typ do nothing but count.
func withRunCounter(t *testing.T, p *intakeAgentProcess, typ string) {
	prev, had := handlerRegistry[typ]
	handlerRegistry[typ] = func(_ *Heartbeat, cmd Command) tools.CommandResult {
		p.runs.add(cmd.ID)
		return completed()
	}
	t.Cleanup(func() {
		delete(handlerRegistry, typ)
		if had {
			handlerRegistry[typ] = prev
		}
	})
}

// The hello of W3c is made from the store's identity, and the server refuses one
// that breaks a rule of reconcileHelloSchema or reconcileAnswerSchema
// (packages/shared/src/validators/commandReconcile.ts). These are those rules,
// held against what the real store hands out: each half once passed its own
// tests while the ids did not match (#14826).
func TestRealStoreIdentityFitsTheReconcileFrames(t *testing.T) {
	api := newRestAPI(t, 403)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	for restarts := range 3 {
		identity := p.store.Identity()
		hello := websocket.ReconcileHello{Type: websocket.ReconcileHelloType, Protocol: websocket.ReconcileProtocol,
			StoreID: identity.StoreID, SessionID: identity.SessionID, Lineage: identity.Lineage, Degraded: p.store.Degraded()}
		checkHello(t, hello)
		if len(hello.Lineage) != restarts+1 {
			t.Fatalf("lineage %v after %d restarts", hello.Lineage, restarts)
		}
		if p.commandJournal.Session() != hello.SessionID {
			t.Fatal("the header names another session than the hello")
		}
		p = p.restart(t, api.URL, nil)
	}
	p.fillStore(t)
	for range 3 {
		p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType})
	}
	rotated := p.store.Identity()
	checkHello(t, websocket.ReconcileHello{Type: websocket.ReconcileHelloType, Protocol: websocket.ReconcileProtocol,
		StoreID: rotated.StoreID, SessionID: rotated.SessionID, Lineage: rotated.Lineage})

	id := uuid.NewString()
	identity, err := p.store.Disown(id, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(websocket.ReconcileAnswer{Type: websocket.ReconcileAnswerType, RequestID: uuid.NewString(),
		StoreID: identity.StoreID, Answers: []websocket.ReconcileAnswerItem{{ID: id, State: websocket.ReconcileNeverAccepted}}})
	if err != nil {
		t.Fatal(err)
	}
	var answer struct {
		StoreID string `json:"storeId"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil || !storeIDSchema.MatchString(answer.StoreID) {
		t.Fatalf("answer %s (%v)", raw, err)
	}
}

var (
	storeIDSchema = regexp.MustCompile(`(?i)^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`)
	// zod's uuid(): RFC versions and variant.
	uuidSchema = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-(?:0{4}-){3}0{12})$`)
)

func checkHello(t *testing.T, hello websocket.ReconcileHello) {
	t.Helper()
	raw, err := json.Marshal(hello)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	lineage, isList := wire["lineage"].([]any)
	ok := len(wire) == 6 && wire["type"] == "reconcile_hello" && wire["protocol"] == float64(1) &&
		storeIDSchema.MatchString(wire["storeId"].(string)) && uuidSchema.MatchString(wire["sessionId"].(string)) &&
		isList && len(lineage) <= 256 && slices.Contains(lineage, wire["sessionId"]) && wire["degraded"] == false
	for _, session := range lineage {
		ok = ok && uuidSchema.MatchString(session.(string))
	}
	if !ok {
		t.Fatalf("the server would refuse %s", raw)
	}
}
