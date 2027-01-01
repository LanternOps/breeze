package sessionbroker

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
)

// TestStopChild is the helper process of the tests below, not a test. It
// starts the run it is sent and then does what STOP_CHILD says. The file it
// leaves shows that it ended by itself.
func TestStopChild(t *testing.T) {
	how := os.Getenv("STOP_CHILD")
	if how == "" {
		t.Skip("only runs as a child process")
	}
	netConn, err := net.Dial("tcp", os.Getenv("STOP_CHILD_ADDR"))
	if err != nil {
		os.Exit(3)
	}
	conn := ipc.NewConn(netConn)
	env, err := conn.Recv()
	if err != nil {
		os.Exit(4)
	}
	var req backupipc.BackupCommandRequest
	if json.Unmarshal(env.Payload, &req) != nil ||
		conn.SendTyped(env.ID, backupipc.TypeBackupResult, backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"started":true}`}) != nil {
		os.Exit(5)
	}
	if how == "finishes" {
		time.Sleep(200 * time.Millisecond)
		if conn.SendTyped("final", backupipc.TypeBackupResult, backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"id":"done"}`}) != nil {
			os.Exit(6)
		}
	}
	_, err = conn.Recv()
	if how == "hangs" {
		time.Sleep(time.Minute)
	}
	if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) && err == nil {
		os.Exit(7)
	}
	time.Sleep(100 * time.Millisecond) // it has something to put away
	if os.WriteFile(os.Getenv("STOP_CHILD_FILE"), []byte("ended"), 0o600) != nil {
		os.Exit(8)
	}
	os.Exit(0)
}

type stopRig struct {
	*backupDeathRig
	cmd    *exec.Cmd
	file   string
	reaped <-chan *exec.Cmd
}

func setStopTimes(t *testing.T, drain, exit time.Duration) {
	t.Helper()
	oldDrain, oldExit := backupHelperStopGrace, backupHelperStopExitGrace
	backupHelperStopGrace, backupHelperStopExitGrace = drain, exit
	t.Cleanup(func() { backupHelperStopGrace, backupHelperStopExitGrace = oldDrain, oldExit })
}

// newStopRig is a broker with a real helper process that executes one run.
func newStopRig(t *testing.T, how string) *stopRig {
	t.Helper()
	r := &stopRig{file: filepath.Join(t.TempDir(), "ended"), reaped: observeBackupHelperReap(t)}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = listener.Close() }()
	if err := listener.(*net.TCPListener).SetDeadline(time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	r.cmd = exec.Command(os.Args[0], "-test.run=^TestStopChild$")
	r.cmd.Env = append(os.Environ(), "STOP_CHILD="+how, "STOP_CHILD_FILE="+r.file, "STOP_CHILD_ADDR="+listener.Addr().String())
	if err := r.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.cmd.Process.Kill() })
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	unused, _ := net.Pipe()
	r.backupDeathRig = newBackupDeathRigOn(t, conn, unused)
	bh := r.broker.backup
	bh.mu.Lock()
	bh.process, bh.cmd, bh.reapOnce = r.cmd.Process, r.cmd, &sync.Once{}
	r.session.PID = r.cmd.Process.Pid
	bh.mu.Unlock()
	if _, err := r.broker.ForwardBackupCommand("cmd-run-1", "backup_run", nil, backupDeathWait, true); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *stopRig) awaitEnd(t *testing.T) {
	t.Helper()
	awaitReapOf(t, r.reaped, r.cmd, "StopBackupHelper")
	select {
	case <-r.disconnected:
	case <-time.After(backupDeathWait):
		t.Fatal("the session of the helper never ended")
	}
	select {
	case <-r.reaped:
		t.Error("the helper was reaped twice")
	default:
	}
	bh := r.broker.backup
	bh.mu.Lock()
	defer bh.mu.Unlock()
	if bh.process != nil || bh.cmd != nil || bh.session != nil || len(bh.activeRuns) != 0 {
		t.Errorf("left behind: %v, %v, %v, %d runs", bh.process, bh.cmd, bh.session, len(bh.activeRuns))
	}
}

func (r *stopRig) endedByItself() bool {
	_, err := os.Stat(r.file)
	return err == nil && r.cmd.ProcessState.Success()
}

// A run that does not finish loses its connection first. The helper puts its
// state away and exits, and nothing kills it. One stop makes one report.
func TestStopBackupHelper_LetsTheHelperEnd(t *testing.T) {
	setStopTimes(t, 150*time.Millisecond, 20*time.Second)
	r := newStopRig(t, "works")
	r.broker.StopBackupHelper()
	r.awaitEnd(t)
	if !r.endedByItself() {
		t.Fatalf("the helper was killed: %v", r.cmd.ProcessState)
	}
	if got := decodeBackupResult(t, r.nextForwarded(t)); got.CommandID != "cmd-run-1" || got.Success || got.Stderr != wantAgentStopText {
		t.Fatalf("reported %+v", got)
	}
	r.expectNoForwarded(t)
}

// A run that finishes shortly after the stop began reports its own result.
func TestStopBackupHelper_RunFinishesFirst(t *testing.T) {
	setStopTimes(t, 20*time.Second, 20*time.Second)
	r := newStopRig(t, "finishes")
	r.broker.StopBackupHelper()
	r.awaitEnd(t)
	if got := decodeBackupResult(t, r.nextForwarded(t)); got.CommandID != "cmd-run-1" || !got.Success || got.Stdout != `{"id":"done"}` {
		t.Fatalf("reported %+v", got)
	}
	r.expectNoForwarded(t)
}

func TestStopBackupHelper_KillsOneThatHangs(t *testing.T) {
	const drain, exit = 100 * time.Millisecond, 400 * time.Millisecond
	setStopTimes(t, drain, exit)
	r := newStopRig(t, "hangs")
	start := time.Now()
	r.broker.StopBackupHelper()
	took := time.Since(start)
	r.awaitEnd(t)
	if r.endedByItself() || took < drain+exit || took > drain+exit+5*time.Second {
		t.Fatalf("after %v: %v", took, r.cmd.ProcessState)
	}
	if got := decodeBackupResult(t, r.nextForwarded(t)); got.Success || got.Stderr != wantAgentStopText {
		t.Fatalf("reported %+v", got)
	}
	r.expectNoForwarded(t)
}

func TestStopBackupHelper_Twice(t *testing.T) {
	setStopTimes(t, 100*time.Millisecond, 20*time.Second)
	r := newStopRig(t, "works")
	var stops sync.WaitGroup
	for range 2 {
		stops.Go(r.broker.StopBackupHelper)
	}
	stops.Wait()
	r.broker.StopBackupHelper()
	r.awaitEnd(t)
	if !r.endedByItself() {
		t.Fatalf("the helper was killed: %v", r.cmd.ProcessState)
	}
	if got := decodeBackupResult(t, r.nextForwarded(t)); got.Stderr != wantAgentStopText {
		t.Fatalf("reported %+v", got)
	}
	r.expectNoForwarded(t)
}

// A helper that has not connected yet has nothing to put away.
func TestStopBackupHelper_WhileItStarts(t *testing.T) {
	setStopTimes(t, 100*time.Millisecond, time.Minute)
	for name, runs := range map[string]map[string]*backupRun{
		"no run":             nil,
		"a run waits for it": {"cmd-1": {state: backupRunRedispatching}},
	} {
		t.Run(name, func(t *testing.T) {
			reaped := observeBackupHelperReap(t)
			cmd := startReapTestHelper(t)
			b := newReapTestBroker(cmd, "")
			ready := make(chan struct{})
			close(ready)
			b.backup.session, b.backup.activeRuns = nil, runs
			b.backup.spawnDone = make(chan struct{})
			b.backup.reservation = &backupSpawnReservation{ready: ready, pid: uint32(cmd.Process.Pid), published: true}
			start := time.Now()
			b.StopBackupHelper()
			if took := time.Since(start); took > 10*time.Second {
				t.Fatalf("took %v", took)
			}
			awaitReapOf(t, reaped, cmd, "StopBackupHelper")
			if _, err := b.claimBackupHelperAdmission(uint32(cmd.Process.Pid)); err == nil {
				t.Fatal("the helper could still connect")
			}
		})
	}
}

// What came before in the same stage shortens the wait for the runs, never the
// time the helper has to end.
func TestStopBackupHelper_EndsBeforeItsStage(t *testing.T) {
	setStopTimes(t, time.Minute, 700*time.Millisecond)
	for name, left := range map[string]time.Duration{
		"some time left": backupHelperStopRoom + 900*time.Millisecond,
		"none left":      -time.Second,
	} {
		t.Run(name, func(t *testing.T) {
			r := newStopRig(t, "hangs")
			start := time.Now()
			r.broker.StopBackupHelperBefore(start.Add(left))
			took := time.Since(start)
			r.awaitEnd(t)
			if want := max(700*time.Millisecond, left-backupHelperStopRoom); took < want || took > want+5*time.Second {
				t.Fatalf("took %v, want %v", took, want)
			}
		})
	}
}
