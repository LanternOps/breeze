package sim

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
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

const reconcileFixtures = "../../../internal/websocket/testdata/reconcile"

const (
	idA    = "11111111-aaaa-4aaa-8aaa-111111111111"
	idB    = "22222222-bbbb-4bbb-8bbb-222222222222"
	idC    = "33333333-cccc-4ccc-8ccc-333333333333"
	reqA   = "7d3e2f1a-0b9c-4d8e-a7f6-5e4d3c2b1a44"
	reqB   = "1c2b3a49-5867-4f0e-9d1c-2b3a49586777"
	script = "run_script"
)

// answerCase is one file of testdata/reconcile/answers (see its README).
type answerCase struct {
	Spec  string `json:"spec"`
	Why   string `json:"why"`
	Store struct {
		StoreID     string        `json:"storeId"`
		Lineage     []string      `json:"lineage"`
		Degraded    bool          `json:"degraded"`
		DisownFails bool          `json:"disownFails"`
		Commands    []caseCommand `json:"commands"`
	} `json:"store"`
	Request    agentws.ReconcileRequest `json:"request"`
	Answer     agentws.ReconcileAnswer  `json:"answer"`
	Replays    []string                 `json:"replays"`
	StoreAfter []caseCommand            `json:"storeAfter"`
	Then       []struct {
		Command agentws.Command `json:"command"`
		Runs    bool            `json:"runs"`
		Why     string          `json:"why"`
	} `json:"then"`
	Server *struct {
		Deliveries map[string][]caseDelivery `json:"deliveries"`
		Believes   []string                  `json:"believes"`
	} `json:"server"`
}

type caseCommand struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	State       string `json:"state"`
	DisownedFor string `json:"disownedFor"`
}

type caseDelivery struct {
	Session         *string `json:"session"`
	ConnectionEnded bool    `json:"connectionEnded"`
	SecondsAgo      int     `json:"secondsAgo"`
}

// model builds the store a case describes.
func (c answerCase) model() *commandStore {
	s := newCommandStore()
	s.storeID, s.lineage = c.Store.StoreID, slices.Clone(c.Store.Lineage)
	s.degraded, s.disownFails = c.Store.Degraded, c.Store.DisownFails
	for _, cmd := range c.Store.Commands {
		held := &storedCommand{id: cmd.ID, typ: cmd.Type, state: commandState(cmd.State), disownedFor: cmd.DisownedFor}
		if held.state == stateFinished {
			held.result = &agentws.CommandResult{CommandID: cmd.ID, Status: "completed"}
		}
		s.commands[cmd.ID] = held
	}
	return s
}

func contents(s *commandStore) []caseCommand {
	out := []caseCommand{}
	for id, c := range s.commands {
		out = append(out, caseCommand{ID: id, Type: c.typ, State: string(c.state), DisownedFor: c.disownedFor})
	}
	return sortedCommands(out)
}

func sortedCommands(in []caseCommand) []caseCommand {
	slices.SortFunc(in, func(a, b caseCommand) int { return strings.Compare(a.ID, b.ID) })
	return in
}

func answerCases(t *testing.T) map[string]answerCase {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(reconcileFixtures, "answers", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatal("no answer cases: a test over an empty folder proves nothing")
	}
	out := map[string]answerCase{}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var c answerCase
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&c); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		out[strings.TrimSuffix(filepath.Base(file), ".json")] = c
	}
	return out
}

func TestModelMatchesAgentAnswerFixtures(t *testing.T) {
	covered := map[agentws.ReconcileState]bool{}
	for name, c := range answerCases(t) {
		t.Run(name, func(t *testing.T) {
			s := c.model()
			answer, replays := s.answer(s.session(), c.Request)
			if !reflect.DeepEqual(answer, &c.Answer) {
				t.Fatalf("%s (%s)\nanswer %+v\nwant   %+v", c.Spec, c.Why, answer, c.Answer)
			}
			for _, item := range answer.Answers {
				covered[item.State] = true
			}
			if !slices.Equal(replays, c.Replays) {
				t.Errorf("replays %v, want %v", replays, c.Replays)
			}
			if got, want := contents(s), sortedCommands(c.StoreAfter); !slices.Equal(got, want) {
				t.Errorf("store after the answer\n%+v\nwant\n%+v", got, want)
			}
			if c.Server != nil {
				believed := []string{}
				for _, item := range answer.Answers {
					if item.State == agentws.ReconcileNeverAccepted && believes(c.Server.Deliveries[item.ID], s.hello()) {
						believed = append(believed, item.ID)
					}
				}
				if !slices.Equal(believed, c.Server.Believes) {
					t.Errorf("the server believes %v, want %v", believed, c.Server.Believes)
				}
			}
			for i, step := range c.Then {
				if ran := s.intake(s.session(), step.Command) == intakeRun; ran != step.Runs {
					t.Errorf("then[%d] %+v: ran %v, want %v (%s)", i, step.Command, ran, step.Runs, step.Why)
				}
			}
		})
	}
	for _, state := range []agentws.ReconcileState{agentws.ReconcileRunning, agentws.ReconcileFinished,
		agentws.ReconcileNeverAccepted, agentws.ReconcileIndeterminate} {
		if !covered[state] {
			t.Errorf("no case answers %q", state)
		}
	}
}

// Both halves of the protocol freeze and this wave's cases describe one exchange.
func TestMixedCaseIsTheFrozenRequestAndAnswer(t *testing.T) {
	c := answerCases(t)["mixed"]
	var request agentws.ReconcileRequest
	var answer agentws.ReconcileAnswer
	for name, into := range map[string]any{"request": &request, "answer": &answer} {
		data, err := os.ReadFile(filepath.Join(reconcileFixtures, name+".json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, into); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(c.Request, request) || !reflect.DeepEqual(c.Answer, answer) {
		t.Fatalf("mixed.json has drifted from request.json and answer.json")
	}
}

func command(id string) agentws.Command { return agentws.Command{ID: id, Type: script} }

func completed(id string) agentws.CommandResult {
	return agentws.CommandResult{CommandID: id, Status: "completed"}
}

func ask(request string, ids ...string) agentws.ReconcileRequest {
	req := agentws.ReconcileRequest{Type: agentws.ReconcileRequestType, RequestID: request}
	for _, id := range ids {
		req.Commands = append(req.Commands, agentws.ReconcileRequestItem{ID: id, Type: script})
	}
	return req
}

func states(a *agentws.ReconcileAnswer) []agentws.ReconcileState {
	var out []agentws.ReconcileState
	for _, item := range a.Answers {
		out = append(out, item.State)
	}
	return out
}

func TestRestartCreatesNewSessionInLineage(t *testing.T) {
	s := newCommandStore()
	first := s.hello()
	if len(first.Lineage) != 1 || first.Lineage[0] != first.SessionID || first.SessionID != s.session() {
		t.Fatalf("a new store lists only its own session: %+v", first)
	}
	s.intake(s.session(), command(idA)) // running or queued when the process dies
	s.intake(s.session(), command(idB))
	s.finish(completed(idB)) // finished, not acknowledged
	s.intake(s.session(), command(idC))
	s.finish(completed(idC))
	s.ack(s.session(), idC)

	interrupted := s.restart()

	second := s.hello()
	if second.StoreID != first.StoreID || !slices.Equal(second.Lineage, []string{first.SessionID, second.SessionID}) {
		t.Fatalf("hello %+v after %+v: want the same store and the new session last", second, first)
	}
	if !slices.Equal(interrupted, []string{idA}) {
		t.Fatalf("interrupted %v, want only the command without a result", interrupted)
	}
	if got := s.result(idA); got == nil || got.Status != "failed" || got.Error != interruptedCommandError {
		t.Fatalf("the interrupted command is not reported: %+v", got)
	}
	if got := s.result(idB); got == nil || got.Status != "completed" {
		t.Fatalf("a stored result was replaced: %+v", got)
	}
	for _, id := range []string{idA, idB, idC} {
		if s.intake(s.session(), command(id)) == intakeRun {
			t.Fatalf("%s runs again after a restart", id)
		}
	}
	answer, _ := s.answer(s.session(), ask(reqA, idA, idB, idC))
	want := []agentws.ReconcileState{agentws.ReconcileFinished, agentws.ReconcileFinished, agentws.ReconcileFinished}
	if !slices.Equal(states(answer), want) {
		t.Fatalf("answers %v, want %v", states(answer), want)
	}
}

func TestLineageIsBounded(t *testing.T) {
	s := newCommandStore()
	for range agentws.ReconcileLineageSessions + 5 {
		s.restart()
	}
	h := s.hello()
	if len(h.Lineage) != agentws.ReconcileLineageSessions || h.Lineage[len(h.Lineage)-1] != h.SessionID {
		t.Fatalf("lineage of %d sessions, current last %v", len(h.Lineage), h.Lineage[len(h.Lineage)-1] == h.SessionID)
	}
}

func TestReinstallLosesStore(t *testing.T) {
	s := newCommandStore()
	before := s.hello()
	s.intake(s.session(), command(idA))
	s.intake(s.session(), command(idB))
	s.finish(completed(idB))
	s.intake(s.session(), command(idC))
	s.finish(completed(idC))
	s.ack(s.session(), idC)

	lost := s.reinstall()

	slices.Sort(lost)
	if !slices.Equal(lost, []string{idA, idB}) {
		t.Fatalf("lost %v, want the two the server had no result of", lost)
	}
	after := s.hello()
	if after.StoreID == before.StoreID || !slices.Equal(after.Lineage, []string{after.SessionID}) || after.SessionID == before.SessionID {
		t.Fatalf("a new install must start a new store and lineage: %+v after %+v", after, before)
	}
	if s.result(idB) != nil || len(s.commands) != 0 {
		t.Fatal("a reinstall kept something of the old store")
	}
	answer, _ := s.answer(s.session(), ask(reqA, idA))
	if !slices.Equal(states(answer), []agentws.ReconcileState{agentws.ReconcileNeverAccepted}) || answer.StoreID != after.StoreID {
		t.Fatalf("answer %+v", answer)
	}
	// What keeps the server from believing it: the old session is not in the lineage.
	old := before.SessionID
	if believes([]caseDelivery{{Session: &old, ConnectionEnded: true, SecondsAgo: 600}}, after) {
		t.Fatal("a delivery to the lost store must not be believed never accepted")
	}
}

// What a process that no longer exists still had in flight must not touch the
// store of the one that replaced it.
func TestAnEarlierSessionCannotUseTheStore(t *testing.T) {
	s := newCommandStore()
	old := s.session()
	s.intake(old, command(idA))
	s.finish(completed(idA))
	s.restart()
	if got := s.intake(old, command(idB)); got != intakeStale {
		t.Fatalf("intake for a dead session = %v", got)
	}
	s.ack(old, idA)
	if s.result(idA) == nil {
		t.Fatal("an acknowledgement read by a dead process deleted the result")
	}
	if answer, _ := s.answer(old, ask(reqA, idC)); answer != nil || s.commands[idC] != nil {
		t.Fatalf("a dead session answered %+v", answer)
	}
}

func TestIntakeDecisions(t *testing.T) {
	s := newCommandStore()
	in := func(cmd agentws.Command) intakeDecision { return s.intake(s.session(), cmd) }
	for _, step := range []struct {
		name string
		do   func()
		cmd  agentws.Command
		want intakeDecision
	}{
		{"unknown", nil, command(idA), intakeRun},
		{"accepted", nil, command(idA), intakeDuplicate},
		{"known in another case", nil, command(strings.ToUpper(idA)), intakeDuplicate},
		{"another type for a known id", nil, agentws.Command{ID: idA, Type: "reboot"}, intakeDuplicate},
		{"finished, not acknowledged", func() { s.finish(completed(idA)) }, command(idA), intakeReplay},
		{"acknowledged", func() { s.ack(s.session(), idA) }, command(idA), intakeDuplicate},
		{"a re-send the store never disowned", nil, agentws.Command{ID: idB, Type: script, RedeliveryOf: reqA}, intakeIgnored},
		{"disowned, plain delivery", func() { s.answer(s.session(), ask(reqA, idB)) }, command(idB), intakeIgnored},
		{"disowned, another request", nil, agentws.Command{ID: idB, Type: script, RedeliveryOf: reqB}, intakeIgnored},
		{"disowned, bound re-send", nil, agentws.Command{ID: idB, Type: script, RedeliveryOf: strings.ToUpper(reqA)}, intakeRun},
		{"the re-send again", nil, agentws.Command{ID: idB, Type: script, RedeliveryOf: reqA}, intakeDuplicate},
		{"rowless id", nil, command("mon-1"), intakeUntracked},
		{"session-bound type", nil, agentws.Command{ID: idC, Type: "terminal_start"}, intakeUntracked},
	} {
		if step.do != nil {
			step.do()
		}
		if got := in(step.cmd); got != step.want {
			t.Errorf("%s: %v, want %v", step.name, got, step.want)
		}
	}
	if len(s.commands) != 2 {
		t.Fatalf("the store lists %d commands, want 2: an ignored or untracked one leaves no trace", len(s.commands))
	}
}

// The store and result files are the real ones' in shape: this pins the
// modelled bytes and flushes of one command's life.
func TestStoreUseOfOneCommand(t *testing.T) {
	s := newCommandStore()
	opened := s.use()
	if opened.Fsyncs != fsyncsNewStore || opened.LogBytes == 0 {
		t.Fatalf("a new store: %+v", opened)
	}
	s.intake(s.session(), command(idA))
	accepted := s.use()
	// {"v":1,"seq":1,"id":"<36>","type":"run_script","state":"accepted","up":0}, a tab, 8 hex digits, a newline
	if got, want := accepted.LogBytes-opened.LogBytes, int64(len(`{"v":1,"seq":1,"id":"`+idA+`","type":"run_script","state":"accepted","up":0}`)+10); got != want {
		t.Errorf("one accepted line is %d bytes, want %d", got, want)
	}
	if accepted.Fsyncs != opened.Fsyncs+1 || accepted.Commands != 1 {
		t.Errorf("accepting costs one flush: %+v after %+v", accepted, opened)
	}
	s.finish(completed(idA))
	finished := s.use()
	if finished.Fsyncs != accepted.Fsyncs+3 { // result file, its directory, the finished line
		t.Errorf("finishing costs three flushes: %+v after %+v", finished, accepted)
	}
	if finished.ResultBytes == 0 {
		t.Error("the stored result takes no space")
	}
	s.ack(s.session(), idA)
	if acked := s.use(); acked.Fsyncs != finished.Fsyncs+1 || s.resultBytes != 0 {
		t.Errorf("acknowledging costs one flush and frees the result: %+v, %d bytes left", acked, s.resultBytes)
	}
}

func TestLogIsCompactedPastItsLimit(t *testing.T) {
	s := newCommandStore()
	var last string
	for s.fsyncs < fsyncsNewStore+3*(compactLogAt/100) {
		last = newID()
		s.intake(s.session(), command(last))
		s.finish(completed(last))
		s.ack(s.session(), last)
	}
	if use := s.use(); use.LogBytes > 2*compactLogAt {
		t.Fatalf("the log grew to %d bytes", use.LogBytes)
	}
	if s.intake(s.session(), command(last)) != intakeDuplicate {
		t.Fatal("compaction forgot a command")
	}
}

// openAtReconnect feeds the reconnect-to-resolution series.
func TestResolutionIsMeasuredFromTheFirstReconnectThatFoundItOpen(t *testing.T) {
	s := newCommandStore()
	s.intake(s.session(), command(idA))
	first := time.Now().Add(-time.Minute)
	s.openAtReconnect(first)
	s.openAtReconnect(first.Add(30 * time.Second))
	s.finish(completed(idA))
	if since, ok := s.ack(s.session(), idA); !ok || !since.Equal(first) {
		t.Fatalf("open since %v (%v), want %v", since, ok, first)
	}
	if _, ok := s.ack(s.session(), idA); ok {
		t.Fatal("a second acknowledgement resolved it again")
	}
}

// The server refuses an answer that names an id twice, and the store keeps one
// spelling of an id and of a request.
func TestAnswerNamesEachCommandOnce(t *testing.T) {
	s := newCommandStore()
	answer, _ := s.answer(s.session(), ask(strings.ToUpper(reqA), idA, strings.ToUpper(idA), idB))
	if len(answer.Answers) != 2 || answer.RequestID != strings.ToUpper(reqA) {
		t.Fatalf("answer %+v", answer)
	}
	if s.intake(s.session(), agentws.Command{ID: idA, Type: script, RedeliveryOf: reqA}) != intakeRun {
		t.Fatal("the re-send for that request did not run")
	}
}

// A command that was open at a reconnect and went with the store never resolves.
func TestACommandLostWithItsStoreStaysUnresolved(t *testing.T) {
	s := newCommandStore()
	s.intake(s.session(), command(idA))
	s.intake(s.session(), command(idB))
	s.finish(completed(idB))
	s.openAtReconnect(time.Now())
	s.ack(s.session(), idB)
	s.reinstall()
	if _, unresolved := s.close(); unresolved != 1 {
		t.Fatalf("unresolved %d, want 1", unresolved)
	}
}

// The session-bound types are a copy of the agent's unexported list.
func TestSessionBoundTypesMatchTheAgent(t *testing.T) {
	names := func(file, fn string) []string {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		_, body, ok := strings.Cut(string(data), "func "+fn+"(")
		if !ok {
			t.Fatalf("%s has no %s", file, fn)
		}
		body, _, _ = strings.Cut(body, "\n}")
		found := regexp.MustCompile(`tools\.Cmd\w+`).FindAllString(body, -1)
		slices.Sort(found)
		return found
	}
	agent := names("../../../internal/heartbeat/heartbeat.go", "isEphemeralCommand")
	model := names("cmdstore_model.go", "sessionBound")
	if len(agent) == 0 || !slices.Equal(agent, model) {
		t.Fatalf("session-bound types: the simulator has %v, the agent %v", model, agent)
	}
}

func TestInterruptedErrorIsTheAgents(t *testing.T) {
	data, err := os.ReadFile("../../../internal/heartbeat/command_journal.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"`+interruptedCommandError+`"`) {
		t.Fatalf("the agent does not report %q", interruptedCommandError)
	}
}
