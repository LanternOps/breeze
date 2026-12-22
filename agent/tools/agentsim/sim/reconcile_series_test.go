package sim

import (
	"encoding/json"
	"maps"
	"math"
	"strings"
	"testing"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

func TestRecorderSeriesPerAnswerResendFailFastAndResolutionTime(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("r", t0, t0, t0.Add(time.Minute))
	for kind, n := range map[string]int{"hello": 2, "request": 3, "answer": 4, "resend": 5} {
		for range n {
			rec.ReconcileFrame(kind)
		}
	}
	for state, n := range map[agentws.ReconcileState]int{
		agentws.ReconcileRunning: 1, agentws.ReconcileFinished: 2, agentws.ReconcileNeverAccepted: 3,
	} {
		for range n {
			rec.ReconcileAnswered(state)
		}
	}
	rec.ResendHandled(true)
	rec.ResendHandled(true)
	rec.ResendHandled(false)
	rec.ResultReplayed()
	rec.ResultReplayed()
	rec.ReconnectResolved(100 * ms)
	rec.ReconnectResolved(200 * ms)
	rec.ReconnectResolved(900 * ms)
	rec.ReconnectUnresolved(2)
	rec.ReconnectUnresolved(3)
	rec.setFailFast(7)
	// Each size is largest in a different store, so neither "last wins" nor a sum passes.
	rec.CommandStore(StoreUse{LogBytes: 500, ResultBytes: 10, Fsyncs: 13, OpenFsyncs: 7, Commands: 2})
	rec.CommandStore(StoreUse{LogBytes: 300, ResultBytes: 90, Fsyncs: 16, OpenFsyncs: 7, Commands: 4})

	r := BuildReport(rec, validConfig(), t0.Add(time.Minute), 1, nil)
	got := r.Reconcile
	if got == nil {
		t.Fatal("no reconcile section")
	}
	if got.Hellos != 2 || got.Requests != 3 || got.Answered != 4 || got.FailFast != 7 || got.ResultReplays != 2 || got.UnresolvedAtRunEnd != 5 {
		t.Fatalf("counts wrong: %+v", got)
	}
	want := map[string]uint64{"running": 1, "finished": 2, "never_accepted": 3, "indeterminate": 0}
	if !maps.Equal(got.Answers, want) {
		t.Fatalf("answers %v, want %v", got.Answers, want)
	}
	if got.Resends != (ResendReport{Received: 3, Run: 2, NotRun: 1}) {
		t.Fatalf("resends %+v", got.Resends)
	}
	lat := got.ReconnectToResolutionMs
	if lat.Count != 3 || math.Abs(lat.Max-900) > 900*0.02 || math.Abs(lat.P50-200) > 200*0.02 {
		t.Fatalf("resolution histogram %+v", lat)
	}
	wantStore := StoreReport{Agents: 2, Commands: 6, MaxLogBytes: 500, MaxResultBytes: 90, Fsyncs: 29, OpenFsyncs: 14, FsyncsPerCommand: 2.5}
	if got.Store != wantStore {
		t.Fatalf("store %+v, want %+v", got.Store, wantStore)
	}

	data, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		`"reconcile":{`, `"hellos":`, `"requests":`, `"answered":4`, `"answers":{`, `"never_accepted":`, `"indeterminate":0`,
		`"resends":{"received":3,"run":2,"notRun":1}`, `"failFast":7`, `"resultReplays":2`,
		`"reconnectToResolutionMs":{`, `"unresolvedAtRunEnd":5`,
		`"store":{"agents":2,"commands":6,"maxLogBytes":500,"maxResultBytes":90,"fsyncs":29,"openFsyncs":14,"fsyncsPerCommand":2.5}`,
	} {
		if !strings.Contains(string(data), key) {
			t.Errorf("JSON lacks %s", key)
		}
	}
}

func TestReportHasNoReconcileSectionWithoutReconcile(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("r", t0, t0, t0.Add(time.Minute))
	rec.CommandStore(StoreUse{}) // an agent that stored nothing
	data, err := json.Marshal(BuildReport(rec, validConfig(), t0.Add(time.Minute), 1, nil))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), `"reconcile":`) {
		t.Fatalf("reconcile section in a run without reconcile: %s", data)
	}
}

// Any one of the three is enough, and a store with no command must not divide by zero.
func TestReportKeepsReconcileSectionForAnyOneSignal(t *testing.T) {
	for name, record := range map[string]func(*Recorder){
		"hello":   func(r *Recorder) { r.ReconcileFrame("hello") },
		"replay":  func(r *Recorder) { r.ResultReplayed() },
		"command": func(r *Recorder) { r.CommandStore(StoreUse{Commands: 1}) },
	} {
		t0 := time.Now()
		rec := NewRecorder("r", t0, t0, t0.Add(time.Minute))
		record(rec)
		r := BuildReport(rec, validConfig(), t0.Add(time.Minute), 1, nil)
		if r.Reconcile == nil {
			t.Errorf("%s: no reconcile section", name)
			continue
		}
		if _, err := json.Marshal(r); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestTimelineCountsReconcileFramesAndReplays(t *testing.T) {
	t0 := time.Now()
	rec := NewRecorder("r", t0, t0, t0.Add(time.Minute))
	rec.ReconcileFrame("hello") // timeline off: must not panic
	rec.ResultReplayed()
	rec.EnableTimeline(time.Hour, time.Hour) // one bucket, so the wall clock cannot split the counts
	rec.ReconcileFrame("hello")
	rec.ReconcileFrame("request")
	rec.ReconcileFrame("answer")
	rec.ResultReplayed()
	rec.ResultReplayed()
	b := rec.Timeline().Buckets()
	if b[0].ReconcileFrames != 3 || b[0].ResultReplays != 2 {
		t.Fatalf("bucket %+v, want 3 reconcile frames and 2 replays", b[0])
	}
}
