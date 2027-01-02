package sim

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// Whole runs in which a command was lost, against servers whose rows say
// otherwise. An independent attempt to make the ledger report "no loss, no
// duplicate" found each of these; none may pass the lab gate again.

// gatePasses is the lab gate: conclusive, 0 lost, 0 duplicates.
func gatePasses(l *LedgerReport) bool {
	return l != nil && l.Conclusive && l.LostCommands != nil && *l.LostCommands == 0 && l.DuplicateExecutions == 0
}

func show(l *LedgerReport) string {
	b, _ := json.Marshal(l)
	return string(b)
}

// mustFailGate names what really happened.
func mustFailGate(t *testing.T, l *LedgerReport, truth string) {
	t.Helper()
	if gatePasses(l) {
		t.Fatalf("the gate passes although %s\n%s", truth, show(l))
	}
}

// bend puts h in front of the fake server; h returns true if it answered.
func bend(f *fakeAPI, h func(w http.ResponseWriter, r *http.Request) bool) {
	f.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !h(w, r) {
			f.serve(w, r)
		}
	})
}

func isRowRead(r *http.Request) (id string, ok bool) {
	id = pathSegment(r.URL.Path, 5)
	return id, r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/devices/") && id != ""
}

func isRowList(r *http.Request) bool {
	return r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/devices/") && pathSegment(r.URL.Path, 5) == ""
}

func isDispatch(r *http.Request) bool {
	return r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v1/devices/")
}

// writeRow answers a row read; result nil is JSON null.
func writeRow(w http.ResponseWriter, id, status string, result map[string]any) {
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"id": id, "status": status, "result": result}})
}

// unansweredRowsRead makes every command with no recorded result read as this row.
func unansweredRowsRead(f *fakeAPI, status string, result map[string]any) {
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		id, ok := isRowRead(r)
		if !ok || f.result(id) != "" {
			return false
		}
		writeRow(w, id, status, result)
		return true
	})
}

func mustRun(t *testing.T, cfg Config) Report {
	t.Helper()
	rep, err := Run(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	return rep
}

// Frames are lost, nothing sends them again, and the server ends the rows by
// anything but the marker timedOutBy.
func TestLostCommandEndedWithoutTheTimeoutMarkerFailsTheGate(t *testing.T) {
	for name, row := range map[string]struct {
		status string
		result map[string]any
	}{
		"cancelled at the claim (commandClaimEligibility.ts)": {"cancelled", map[string]any{"status": "cancelled", "cancelledBy": "claim_eligibility"}},
		"cancelled as unwritten (commandQueue.ts)":            {"cancelled", map[string]any{"status": "cancelled", "cancelledBy": "server", "notWritten": true}},
		"failed by the server, no marker":                     {"failed", map[string]any{"status": "timeout", "error": "no response from agent"}},
		"failed with no result":                               {"failed", nil},
		"a status the ledger does not know, not terminal":     {"held", nil},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			unansweredRowsRead(f, row.status, row.result)
			cfg := runnerConfig(f, t.TempDir())
			cfg.Faults.DropCommand = 0.5
			l := mustRun(t, cfg).Ledger
			if l.Faults.CommandsDropped == 0 {
				t.Fatal("nothing was lost")
			}
			mustFailGate(t, l, fmt.Sprintf("%d commands never reached an agent (rows.otherTerminal %d)", l.Faults.CommandsDropped, l.Rows.OtherTerminal))
		})
	}
}

// The server ends every lost command as not_received although reconcile is off:
// no agent was asked and none said never_accepted.
func TestNotReceivedWithoutProofFailsTheGate(t *testing.T) {
	f := newFakeAPI(t)
	unansweredRowsRead(f, "failed", map[string]any{"status": "not_received"})
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropCommand = 0.5
	rep := mustRun(t, cfg)
	if rep.Reconcile.Answers[string(agentws.ReconcileNeverAccepted)] != 0 || rep.Reconcile.Hellos != 0 {
		t.Fatalf("reconcile ran: %+v", rep.Reconcile)
	}
	mustFailGate(t, rep.Ledger, fmt.Sprintf("%d commands were lost and no agent ever answered never_accepted (hellos %d, rows.notReceived %d)",
		rep.Ledger.Faults.CommandsDropped, rep.Reconcile.Hellos, rep.Ledger.Rows.NotReceived))
}

// Not one result reaches the server; it completes the row on its own (on the
// hand-off, or on a "finished" answer), so the output is lost.
func TestCompletedRowWithoutAResultFailsTheGate(t *testing.T) {
	f := newFakeAPI(t)
	unansweredRowsRead(f, "completed", nil)
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropResult = 1
	l := mustRun(t, cfg).Ledger
	f.mu.Lock()
	got := len(f.results)
	f.mu.Unlock()
	if got != 0 || l.Executions == 0 {
		t.Fatalf("results %d executions %d", got, l.Executions)
	}
	mustFailGate(t, l, fmt.Sprintf("%d commands ran and the server got 0 results (rows.completed %d)", l.Executions, l.Rows.Completed))
}

// The admin read ignores the command id and answers with the device's newest
// completed row. The commands whose result was lost look completed.
func TestRowOfAnotherCommandFailsTheGate(t *testing.T) {
	shortLedgerPoll(t)
	f := newFakeAPI(t)
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		id, ok := isRowRead(r)
		if !ok || f.result(id) != "" {
			return false
		}
		f.mu.Lock()
		other := ""
		for c := range f.results {
			other = c
		}
		f.mu.Unlock()
		writeRow(w, other, "completed", map[string]any{"status": "completed", "exitCode": 0})
		return true
	})
	cfg := runnerConfig(f, t.TempDir())
	cfg.Faults.DropResult = 0.5
	l := mustRun(t, cfg).Ledger
	if l.Faults.ResultsDropped == 0 {
		t.Fatal("nothing was lost")
	}
	mustFailGate(t, l, fmt.Sprintf("%d results were lost; their rows were answered with another command's row", l.Faults.ResultsDropped))
}

// One command id, written two ways, runs twice on one agent. Postgres reads all
// of these spellings as the same uuid.
func TestDuplicateUnderAnotherSpellingFailsTheGate(t *testing.T) {
	for name, c := range map[string]struct {
		spell     func(string) string
		reinstall bool
	}{
		"upper case after a reinstall": {strings.ToUpper, true},
		"no dashes, no reinstall":      {func(s string) string { return strings.ReplaceAll(s, "-", "") }, false},
		"upper and lower, no dashes":   {func(s string) string { return strings.ToUpper(strings.ReplaceAll(s, "-", "")) }, false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			a, id, rec, cancel := runAgent(t, f, nil)
			eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "no socket")
			rec.Ledger().Dispatched(idA, id.DeviceID)
			_ = f.pushWS(id.AgentID, idA)
			eventually(t, 2*time.Second, func() bool { return f.result(idA) != "" }, "no result")
			if c.reinstall {
				before := len(f.sessions(id.AgentID, "ws"))
				a.restart(true)
				eventually(t, 2*time.Second, func() bool { return len(f.sessions(id.AgentID, "ws")) > before && a.ws.Connected() }, "no reconnect")
			}
			again := c.spell(idA)
			_ = f.pushWS(id.AgentID, again)
			eventually(t, 2*time.Second, func() bool { return f.result(again) != "" }, "the second delivery did not run")
			cancel()
			time.Sleep(50 * ms)
			joinRows(t, f, rec)
			l := rec.Ledger().Report()
			mustFailGate(t, l, fmt.Sprintf("the agent ran %s twice (executions %d, commands %d)", idA, l.Executions, l.Commands))
		})
	}
}

// createRowOnly commits a row for a dispatch and never hands it over.
func createRowOnly(f *fakeAPI, deviceID string) string {
	id := newID()
	f.mu.Lock()
	f.created = append(f.created, id)
	if f.createdFor == nil {
		f.createdFor = map[string]string{}
	}
	f.createdFor[id] = deviceID
	f.mu.Unlock()
	return id
}

// A command was created and lost, and the run never learns that it exists.
func TestCommandWithoutADispatchAnswerIsFound(t *testing.T) {
	type state struct {
		mu     sync.Mutex
		n      int
		lost   []string
		device string // of the dispatch that hangs
		once   sync.Once
	}
	lose := func(s *state, id string) { s.mu.Lock(); s.lost = append(s.lost, id); s.mu.Unlock() }
	nth := func(s *state) int { s.mu.Lock(); defer s.mu.Unlock(); s.n++; return s.n }
	for name, server := range map[string]func(f *fakeAPI, s *state) func(http.ResponseWriter, *http.Request) bool{
		// The API answers 502 and commits; the list leaves the rows out.
		"the list omits them": func(f *fakeAPI, s *state) func(http.ResponseWriter, *http.Request) bool {
			return func(w http.ResponseWriter, r *http.Request) bool {
				switch {
				case isDispatch(r) && nth(s) <= 2:
					lose(s, createRowOnly(f, pathSegment(r.URL.Path, 3)))
					w.WriteHeader(http.StatusBadGateway)
				case isRowList(r):
					writeJSON(w, http.StatusOK, map[string]any{"data": []any{}})
				default:
					return false
				}
				return true
			}
		},
		// The dispatch hangs in the API past the client's timeout and commits
		// after the one list read at the start of the join.
		"committed after the list was read": func(f *fakeAPI, s *state) func(http.ResponseWriter, *http.Request) bool {
			return func(w http.ResponseWriter, r *http.Request) bool {
				switch {
				case isDispatch(r) && nth(s) == 1:
					s.device = pathSegment(r.URL.Path, 3)
					w.WriteHeader(http.StatusGatewayTimeout)
				case isRowList(r):
					f.serve(w, r)
					s.once.Do(func() { lose(s, createRowOnly(f, s.device)) }) // before the answer is flushed
				default:
					return false
				}
				return true
			}
		},
		// Postgres's clock is 5 s behind the API process that answered the login
		// (createdAt is the database's, the Date header the API's).
		"the database clock is behind": func(f *fakeAPI, s *state) func(http.ResponseWriter, *http.Request) bool {
			return func(w http.ResponseWriter, r *http.Request) bool {
				switch {
				case isDispatch(r) && nth(s) == 1:
					lose(s, createRowOnly(f, pathSegment(r.URL.Path, 3)))
					w.WriteHeader(http.StatusBadGateway)
				case isRowList(r):
					s.mu.Lock()
					rows := []any{}
					for _, id := range s.lost {
						rows = append(rows, map[string]any{"id": id, "type": "refresh_inventory", "createdAt": time.Now().Add(-10 * time.Second).UTC()})
					}
					s.mu.Unlock()
					writeJSON(w, http.StatusOK, map[string]any{"data": rows})
				default:
					return false
				}
				return true
			}
		},
		// Created, and answered with a 2xx that is not 201.
		"answered 202": func(f *fakeAPI, s *state) func(http.ResponseWriter, *http.Request) bool {
			return func(w http.ResponseWriter, r *http.Request) bool {
				if !isDispatch(r) || nth(s) > 3 {
					return false
				}
				id := createRowOnly(f, pathSegment(r.URL.Path, 3))
				lose(s, id)
				writeJSON(w, http.StatusAccepted, map[string]any{"id": id})
				return true
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			f.setUnansweredRow("failed", true) // what those rows read as, if anybody asked
			s := &state{}
			bend(f, server(f, s))
			rep := mustRun(t, runnerConfig(f, t.TempDir()))
			eventually(t, time.Second, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.lost) > 0 }, "nothing was lost")
			if hidden := name == "the list omits them" || name == "the database clock is behind"; hidden {
				// Nothing tells these from a dispatch that created no row, as when the
				// API is down. The report must say how many there are.
				if got := rep.Ledger.UnfoundDispatches; got < uint64(len(s.lost)) {
					t.Fatalf("%d created commands were hidden from the run, unfoundDispatches %d\n%s", len(s.lost), got, show(rep.Ledger))
				}
				return
			}
			mustFailGate(t, rep.Ledger, fmt.Sprintf("%d created commands were lost (unknownDispatches %d, commands.dispatchFailures %d)",
				len(s.lost), rep.Ledger.UnknownDispatches, rep.Commands.DispatchFailures))
		})
	}
}

// The dispatch answer is lost but the command arrives and runs. The list then
// skips it because the ledger already has the id, so it never counts as this
// run's own, and a 404 for its row reads as "a command type with no row".
func TestOwnCommandWithNoRowFailsTheGate(t *testing.T) {
	shortLedgerPoll(t)
	f := newFakeAPI(t)
	var mu sync.Mutex
	hidden := map[string]bool{}
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		mu.Lock()
		defer mu.Unlock()
		if id, ok := isRowRead(r); ok && hidden[id] {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "Command not found"})
			return true
		}
		if isDispatch(r) && len(hidden) < 3 {
			got := httptest.NewRecorder()
			f.serve(got, r)
			var out struct{ ID string }
			_ = json.Unmarshal(got.Body.Bytes(), &out)
			if out.ID != "" {
				hidden[out.ID] = true
			}
			w.WriteHeader(http.StatusBadGateway)
			return true
		}
		return false
	})
	cfg := runnerConfig(f, t.TempDir())
	l := mustRun(t, cfg).Ledger
	mustFailGate(t, l, fmt.Sprintf("the server has no row for %d commands this run queued and its agents ran (rows.notFound %d)", len(hidden), l.Rows.NotFound))
}

// Every command is interrupted by a restart, and the server records none of the
// reports. It says so in the row, or fails the row for a reason of its own.
func TestFailureTheServerDidNotRecordFailsTheGate(t *testing.T) {
	for name, result := range map[string]map[string]any{
		"parked as result_processing_failed": {"status": "result_processing_failed", "agentStatus": "failed", "processingFailedAt": "2026-12-21T00:00:00Z"},
		"failed by the server, no marker":    {"status": "failed", "error": "device went offline"},
		"failed with no result":              nil,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			f.setRefuseREST(http.StatusInternalServerError)
			f.setSwallowResults(-1)
			unansweredRowsRead(f, "failed", result)
			cfg := runnerConfig(f, t.TempDir())
			cfg.Faults.Kill = 1
			cfg.Duration = 8 * time.Second // longer than runEndGrace, or every result is "too new"
			l := mustRun(t, cfg).Ledger
			f.mu.Lock()
			got := len(f.results)
			f.mu.Unlock()
			if got != 0 {
				t.Fatalf("the server recorded %d results", got)
			}
			mustFailGate(t, l, fmt.Sprintf("the server recorded 0 results of %d commands (rows.failedAsReported %d, rows.heldAtRunEnd %d, rows.cutOffByRunEnd %d)",
				l.Commands, l.Rows.FailedAsReported, l.Rows.HeldAtRunEnd, l.Rows.CutOffByRunEnd))
		})
	}
}

// A stored identity the server no longer accepts. The commander keeps the old
// device id, whose agent is gone.
func TestCommandsAreQueuedOnlyForDevicesWithAnAgent(t *testing.T) {
	for name, enrollWorks := range map[string]bool{"re-enrolled as a new device": true, "could not re-enroll": false} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFakeAPI(t)
			dir := t.TempDir()
			mustRun(t, runnerConfig(f, dir))
			f.mu.Lock()
			for agent := range f.tokens {
				f.tokens[agent] = "rotated"
				break
			}
			f.mu.Unlock()
			bend(f, func(w http.ResponseWriter, r *http.Request) bool {
				if RouteKey(r.Method, r.URL.Path) != RouteEnroll || enrollWorks {
					return false
				}
				w.WriteHeader(http.StatusForbidden)
				return true
			})
			f.setUnansweredRow("failed", true)
			rep := mustRun(t, runnerConfig(f, dir))
			if !gatePasses(rep.Ledger) {
				t.Fatalf("commands were queued for a device whose agent is gone (reenrolled %d, enrollFailures %d)\n%s",
					rep.Agents.Reenrolled, rep.Agents.EnrollFailures, show(rep.Ledger))
			}
		})
	}
}

// A run whose commander reached nobody still reports what it could not join.
func TestLedgerIsReportedWhenNothingWasDispatched(t *testing.T) {
	f := newFakeAPI(t)
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		if !isDispatch(r) {
			return false
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		return true
	})
	l := mustRun(t, runnerConfig(f, t.TempDir())).Ledger
	if l == nil || l.Conclusive || l.UnfoundDispatches == 0 {
		t.Fatalf("ledger %s", show(l))
	}
}

// A server that answers every page of the command list alike must not keep the
// join from ending.
func TestCommandListThatRepeatsItselfEndsTheJoin(t *testing.T) {
	f := newFakeAPI(t)
	page := []any{}
	for range listPageSize {
		page = append(page, map[string]any{"id": newID(), "type": "refresh_inventory", "createdAt": time.Now().Add(time.Minute).UTC()})
	}
	bend(f, func(w http.ResponseWriter, r *http.Request) bool {
		if !isRowList(r) {
			return false
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": page})
		return true
	})
	rec := newTestRecorder()
	c := &Commander{ServerURL: f.srv.URL, Client: &http.Client{}, Rec: rec, Cfg: CommanderConfig{CommandType: "refresh_inventory"}, token: "admin-jwt"}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.addUnknownRows(ctx, rec.Ledger(), dev, time.Now(), time.Now()); err != nil {
		t.Fatalf("the list was read until the deadline: %v", err)
	}
	if c.found[dev] != listPageSize {
		t.Fatalf("found %d rows, want %d", c.found[dev], listPageSize)
	}
}
