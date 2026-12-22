package heartbeat

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/oemupdates"
	"github.com/breeze-rmm/agent/internal/procident"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// #14541 item 2: dcu-cli outlives an agent stop (its installs run under Dell's
// service). The next start must not report the run as interrupted while the
// tool is still installing, and must report what it did once it exits.

const orphanApplyFailed = "1 updates were selected. Download Size: 26.9 MB\r\n" +
	"[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n" +
	"Finished installing the updates.\r\n" +
	"1 of 1 update(s) failed to install.\r\n" +
	"[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n" +
	"Execution completed.\r\n" +
	"The program exited with return code: 1\r\n"

const orphanScan = "MWYXY: Dell OptiPlex 7060 System BIOS - BIOS -- Urgent -- BI\r\n" +
	"The program exited with return code: 0\r\n"

type orphanRig struct {
	root   string
	store  oemupdates.Store
	alive  atomic.Bool
	outbox *resultOutbox
}

func newOrphanRig(t *testing.T) *orphanRig {
	t.Helper()
	base, _ := filepath.EvalSymlinks(t.TempDir())
	rig := &orphanRig{root: t.TempDir(), store: oemupdates.NewDirStore(filepath.Join(base, "oem"))}
	rig.alive.Store(true)
	rig.outbox = newResultOutbox(rig.root)
	prevStore, prevAlive, prevGuard, prevGOOS := oemStore, oemProcessAlive, oemRecoveryGuard, oemGOOS
	oemGOOS = "windows"
	oemStore = func() oemupdates.Store { return rig.store }
	oemProcessAlive = func(procident.Ref) (bool, error) { return rig.alive.Load(), nil }
	oemRecoveryGuard = func() oemupdates.FlashGuard { return nil }
	t.Cleanup(func() {
		oemStore, oemProcessAlive, oemRecoveryGuard, oemGOOS = prevStore, prevAlive, prevGuard, prevGOOS
	})

	dir, err := rig.store.Dir("work")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "dell-scan.out"), []byte(orphanScan), 0o600); err != nil {
		t.Fatal(err)
	}
	tool := procident.Ref{PID: 4242, CreatedMs: 9}
	if err := oemupdates.WriteMarker(rig.store, oemupdates.Marker{
		CommandID: journalTestCmdID, Lane: "dell", Trigger: "on_demand", StartedAt: time.Now().Add(-10 * time.Minute),
		Stage: oemupdates.StageInstalling, ToolVersion: "5.7.2", ToolProcess: &tool, ToolOutput: filepath.Join(dir, "dell-apply.out"),
	}); err != nil {
		t.Fatal(err)
	}
	newCommandJournal(commandJournalDir(rig.root)).Begin(Command{ID: journalTestCmdID, Type: tools.CmdOemUpdateRun})
	return rig
}

func (rig *orphanRig) toolFinishes(t *testing.T) {
	t.Helper()
	dir, _ := rig.store.Dir("work")
	if err := os.WriteFile(filepath.Join(dir, "dell-apply.out"), []byte(orphanApplyFailed), 0o600); err != nil {
		t.Fatal(err)
	}
	rig.alive.Store(false)
}

// reported returns the results waiting in the outbox, and acknowledges them.
func (rig *orphanRig) reported(t *testing.T) []oemupdates.RunResult {
	t.Helper()
	var out []oemupdates.RunResult
	for _, r := range flushAll(t, rig.outbox) {
		var rr oemupdates.RunResult
		if err := json.Unmarshal([]byte(r.Stdout), &rr); err != nil {
			t.Fatalf("stdout = %q: %v", r.Stdout, err)
		}
		out = append(out, rr)
		ackOnSocket(rig.outbox, r.CommandID)
	}
	return out
}

func TestJournalWaitsForAnOrphanedToolThenReportsWhatItDid(t *testing.T) {
	rig := newOrphanRig(t)
	j := newCommandJournal(commandJournalDir(rig.root))
	if n := j.Recover(rig.outbox); n != 0 {
		t.Fatalf("reported %d results while the tool still runs", n)
	}
	recoverOemRuns()
	if left := jsonFilesIn(t, commandJournalDir(rig.root)); len(left) != 1 {
		t.Fatalf("journal = %v; the entry must wait for the tool", left)
	}
	if m, ok := oemupdates.ReadInterruptedMarker(rig.store); !ok || m.CommandID != journalTestCmdID {
		t.Fatalf("marker closed while the tool runs: %+v", m)
	}

	stop := make(chan struct{})
	tick := make(chan time.Time)
	done := make(chan struct{})
	go func() { watchOrphanedOemRun(stop, tick, j, rig.outbox, func() {}); close(done) }()
	sendTick(t, tick, done) // still running, or already reading the finished tool
	rig.toolFinishes(t)
	sendTick(t, tick, done) // the watch may have reported on the last read
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		close(stop)
		t.Fatal("the watch did not end once the tool exited")
	}
	got := rig.reported(t)
	if len(got) != 1 || got[0].Outcome != oemupdates.OutcomeFailed || got[0].RebootRequired || errorCodeString(got[0]) != "updates_failed" {
		t.Fatalf("reported = %+v; want the tool's own result", got)
	}
	if left := jsonFilesIn(t, commandJournalDir(rig.root)); len(left) != 0 {
		t.Fatalf("journal = %v after the report", left)
	}
	if _, open := oemupdates.ReadInterruptedMarker(rig.store); open {
		t.Fatal("marker still open after the report")
	}
}

func TestJournalReadsAnOrphanThatFinishedWhileTheAgentWasDown(t *testing.T) {
	rig := newOrphanRig(t)
	rig.toolFinishes(t)
	if n := newCommandJournal(commandJournalDir(rig.root)).Recover(rig.outbox); n != 1 {
		t.Fatalf("reported %d", n)
	}
	got := rig.reported(t)
	if len(got) != 1 || got[0].Outcome != oemupdates.OutcomeFailed || len(got[0].Items) != 1 {
		t.Fatalf("reported = %+v", got)
	}
}

func TestTheOrphanWatchStopsWithTheAgent(t *testing.T) {
	rig := newOrphanRig(t)
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		watchOrphanedOemRun(stop, make(chan time.Time), newCommandJournal(commandJournalDir(rig.root)), rig.outbox, func() {})
		close(done)
	}()
	close(stop)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the watch outlived the agent stop")
	}
}

// A command this process is running is never reported from the journal as an
// orphan, whatever the marker says.
func TestRecoverOneLeavesALiveCommandAlone(t *testing.T) {
	root := t.TempDir()
	j := newCommandJournal(commandJournalDir(root))
	j.Begin(Command{ID: journalTestCmdID, Type: tools.CmdOemUpdateRun})
	if j.RecoverOne(journalTestCmdID, newResultOutbox(root)) {
		t.Fatal("reported a command this process is running")
	}
	if left := jsonFilesIn(t, commandJournalDir(root)); len(left) != 1 {
		t.Fatalf("journal = %v", left)
	}
}

// A marker that cannot be read for a moment does not end the watch.
func TestTheOrphanWatchSurvivesAnUnreadableMarker(t *testing.T) {
	// The watch reads the marker at start (retrying until it reads), then once
	// after each tick it takes. A tick taken proves the read before it did not
	// end the watch. Each case makes the marker unreadable for two full reads.
	for _, c := range []struct {
		name string
		// unreadableAtStart: the first read at start fails; otherwise the
		// reads in the main loop do.
		unreadableAtStart bool
	}{{"at start", true}, {"while watching", false}} {
		t.Run(c.name, func(t *testing.T) {
			rig := newOrphanRig(t)
			j := newCommandJournal(commandJournalDir(rig.root))
			j.Recover(rig.outbox)
			dir, _ := rig.store.Dir("work")
			marker := filepath.Join(filepath.Dir(dir), "run.json")
			good, err := os.ReadFile(marker)
			if err != nil {
				t.Fatal(err)
			}
			breakMarker := func() {
				if err := os.WriteFile(marker, []byte("{not json"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			stop := make(chan struct{})
			defer close(stop)
			tick := make(chan time.Time)
			done := make(chan struct{})
			if c.unreadableAtStart {
				breakMarker()
			}
			go func() { watchOrphanedOemRun(stop, tick, j, rig.outbox, func() {}); close(done) }()
			if !c.unreadableAtStart {
				// Taken: the watch read the good marker and is in its loop.
				if !sendTick(t, tick, done) {
					t.Fatal("the watch ended while the tool ran")
				}
				breakMarker()
				// The read after the tick above may still see the good marker.
				if !sendTick(t, tick, done) {
					t.Fatal("the watch ended while the tool ran")
				}
			}
			// The read before each of these ticks sees the unreadable marker:
			// it is restored only after both are taken.
			for range 2 {
				if !sendTick(t, tick, done) {
					t.Fatal("the watch ended on an unreadable marker")
				}
			}
			if err := os.WriteFile(marker, good, 0o600); err != nil {
				t.Fatal(err)
			}
			rig.toolFinishes(t)
			// The read after the last tick may already see the restored marker
			// and report; either way the watch must end now.
			sendTick(t, tick, done)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the watch did not report once the marker read again")
			}
			if got := rig.reported(t); len(got) != 1 || got[0].Outcome != oemupdates.OutcomeFailed {
				t.Fatalf("reported = %+v", got)
			}
		})
	}
}

// #14541 follow-up 2: the tool exits between the journal's deferral and the
// marker's recovery at start. The marker closes with the finished result, and
// the deferred entry must still be reported at this start, not the next.
func TestAnOrphanThatExitsDuringStartIsReportedAtThisStart(t *testing.T) {
	rig := newOrphanRig(t)
	j := newCommandJournal(commandJournalDir(rig.root))
	if n := j.Recover(rig.outbox); n != 0 {
		t.Fatalf("reported %d while the tool ran", n)
	}
	rig.toolFinishes(t) // exits here, before the marker is recovered
	recoverOemRunsAtStart(j, rig.outbox)
	if _, open := oemupdates.ReadInterruptedMarker(rig.store); open {
		t.Fatal("marker still open")
	}
	got := rig.reported(t)
	if len(got) != 1 || got[0].Outcome != oemupdates.OutcomeFailed || got[0].RebootRequired {
		t.Fatalf("reported = %+v; want the finished run's outcome", got)
	}
	if left := jsonFilesIn(t, commandJournalDir(rig.root)); len(left) != 0 {
		t.Fatalf("journal = %v", left)
	}
	// With the entry gone, a second pass reports nothing.
	recoverOemRunsAtStart(j, rig.outbox)
	if again := rig.reported(t); len(again) != 0 {
		t.Fatalf("reported again: %+v", again)
	}
}

// sendTick hands the watch one tick, or reports that it has ended. It never
// blocks on a watch that is gone.
func sendTick(t *testing.T, tick chan<- time.Time, done <-chan struct{}) (taken bool) {
	t.Helper()
	select {
	case tick <- time.Now():
		return true
	case <-done:
		return false
	case <-time.After(5 * time.Second):
		t.Fatal("the watch neither took a tick nor ended")
		return false
	}
}

// unreadableStore cannot read the run marker for now, as while a scanner holds
// the file.
type unreadableStore struct {
	oemupdates.Store
	failing *atomic.Bool
}

func (s unreadableStore) ReadFile(name string) ([]byte, error) {
	if s.failing.Load() {
		return nil, errors.New("the process cannot access the file")
	}
	return s.Store.ReadFile(name)
}

// A marker the agent cannot read at start may belong to a tool that still runs:
// the run is not reported failed on that ground, and its own result follows
// (#14818).
func TestAMarkerUnreadableAtStartDoesNotCostTheRunItsResult(t *testing.T) {
	rig := newOrphanRig(t)
	var failing atomic.Bool
	failing.Store(true)
	oemStore = func() oemupdates.Store { return unreadableStore{rig.store, &failing} }
	j := newCommandJournal(commandJournalDir(rig.root))
	if n := j.Recover(rig.outbox); n != 0 {
		t.Fatalf("reported %+v without knowing whether the tool still runs", rig.reported(t))
	}
	recoverOemRunsAtStart(j, rig.outbox)

	stop, tick, done := make(chan struct{}), make(chan time.Time), make(chan struct{})
	defer close(stop)
	go func() { watchOrphanedOemRun(stop, tick, j, rig.outbox, func() {}); close(done) }()
	sendTick(t, tick, done)
	failing.Store(false)
	rig.toolFinishes(t)
	sendTick(t, tick, done)
	waitClosed(t, done, "the watch")
	if got := rig.reported(t); len(got) != 1 || errorCodeString(got[0]) != "updates_failed" {
		t.Fatalf("reported = %+v; want the tool's own result", got)
	}
}

// A run that never started a tool, behind a marker unreadable at start, is
// reported once the marker reads.
func TestAMarkerUnreadableAtStartStillReportsARunWithoutATool(t *testing.T) {
	rig := newOrphanRig(t)
	if err := oemupdates.WriteMarker(rig.store, oemupdates.Marker{
		CommandID: journalTestCmdID, Lane: "dell", Trigger: "on_demand", StartedAt: time.Now(), Stage: oemupdates.StageVerifying,
	}); err != nil {
		t.Fatal(err)
	}
	var failing atomic.Bool
	failing.Store(true)
	oemStore = func() oemupdates.Store { return unreadableStore{rig.store, &failing} }
	j := newCommandJournal(commandJournalDir(rig.root))
	j.Recover(rig.outbox)
	recoverOemRunsAtStart(j, rig.outbox)
	failing.Store(false)

	done := make(chan struct{})
	go func() {
		watchOrphanedOemRun(make(chan struct{}), make(chan time.Time), j, rig.outbox, func() {})
		close(done)
	}()
	waitClosed(t, done, "the watch")
	if got := rig.reported(t); len(got) != 1 || errorCodeString(got[0]) != "agent_restarted_during_verifying" {
		t.Fatalf("reported = %+v", got)
	}
	if _, open := oemupdates.ReadInterruptedMarker(rig.store); open {
		t.Fatal("marker still open")
	}
}

// A corrupt marker never reads: the run is reported at once, as before.
func TestACorruptMarkerAtStartIsReportedAtOnce(t *testing.T) {
	rig := newOrphanRig(t)
	if err := rig.store.WriteFile("run.json", []byte("{not json")); err != nil {
		t.Fatal(err)
	}
	if n := newCommandJournal(commandJournalDir(rig.root)).Recover(rig.outbox); n != 1 {
		t.Fatalf("reported %d", n)
	}
}
