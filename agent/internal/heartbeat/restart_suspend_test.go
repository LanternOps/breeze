package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

type rsFiles struct {
	mu    sync.Mutex
	files map[string][]byte
}

func (s *rsFiles) ReadFile(name string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.files[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return b, nil
}
func (s *rsFiles) WriteFile(name string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[name] = append([]byte(nil), data...)
	return nil
}
func (s *rsFiles) Remove(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, name)
	return nil
}

type rsVolume struct {
	st      restartsuspend.Status
	resumes int
}

func (v *rsVolume) Status(context.Context) (restartsuspend.Status, error) { return v.st, nil }
func (v *rsVolume) Suspend(_ context.Context, n int) error {
	v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, n
	return nil
}
func (v *rsVolume) Resume(context.Context) error {
	v.resumes++
	v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
	return nil
}

func useRestartSuspend(t *testing.T, v *rsVolume) *restartsuspend.Guard {
	t.Helper()
	n := 0
	g := restartsuspend.New(restartsuspend.Deps{
		Volume:        v,
		Store:         &rsFiles{files: map[string][]byte{}},
		Now:           time.Now,
		BootSeq:       func() (uint64, bool) { return 9, true },
		RebootPending: func() (bool, error) { return false, nil },
		GuardHeld:     func() (bool, error) { return false, nil },
		InSafeMode:    func() bool { return false },
		NewID:         func() string { n++; return fmt.Sprintf("ev-%02d", n) },
	})
	prev := restartsuspend.Default()
	restartsuspend.SetDefault(g)
	t.Cleanup(func() { restartsuspend.SetDefault(prev) })
	return g
}

func TestParseBootSeq(t *testing.T) {
	cases := []struct {
		in   string
		want uint64
		ok   bool
	}{
		{"windows:42", 42, true},
		{"windows:0", 0, true},
		{"windows-boottime:1700000000", 0, false},
		{"process:12:34", 0, false},
		{"windows:abc", 0, false},
		{"", 0, false},
	}
	for _, c := range cases {
		got, ok := parseBootSeq(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("parseBootSeq(%q) = (%d, %v), want (%d, %v)", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestHeartbeatCarriesPendingRestartBitLockerEventsOldestFirst(t *testing.T) {
	g := useRestartSuspend(t, &rsVolume{st: restartsuspend.Status{Installed: false}})
	if evs := restartBitLockerEvents(); evs != nil {
		t.Fatalf("no events yet: got %v", evs)
	}
	b, _ := json.Marshal(HeartbeatPayload{RestartBitLockerEvents: restartBitLockerEvents()})
	if strings.Contains(string(b), "restartBitLockerEvents") {
		t.Fatalf("the key must be absent with no events: %s", b)
	}
	for i := range 25 {
		ticket, _, _ := g.BeforeRestart(context.Background(), fmt.Sprintf("cmd-%02d", i), "reboot", 0)
		ticket.Issued()
	}
	evs := restartBitLockerEvents()
	if len(evs) != 20 || evs[0].Owner != "cmd-00" {
		t.Fatalf("got %d events starting %q, want the 20 oldest", len(evs), evs[0].Owner)
	}
	b, _ = json.Marshal(HeartbeatPayload{RestartBitLockerEvents: evs})
	if !strings.Contains(string(b), `"restartBitLockerEvents":[{"id":"ev-01"`) {
		t.Fatalf("payload = %s", b)
	}
}

func TestServerAcknowledgementDeletesEvents(t *testing.T) {
	g := useRestartSuspend(t, &rsVolume{st: restartsuspend.Status{Installed: false}})
	for i := range 3 {
		ticket, _, _ := g.BeforeRestart(context.Background(), fmt.Sprintf("cmd-%d", i), "reboot", 0)
		ticket.Issued()
	}
	var resp HeartbeatResponse
	if err := json.Unmarshal([]byte(`{"acknowledgedRestartBitLockerEventIds":["ev-01","ev-03","nope"]}`), &resp); err != nil {
		t.Fatal(err)
	}
	applyRestartBitLockerAck(&resp)
	evs := g.PendingEvents(10)
	if len(evs) != 1 || evs[0].ID != "ev-02" {
		t.Fatalf("left = %+v, want only ev-02", evs)
	}
}

type countingChecker struct{ n atomic.Int32 }

func (c *countingChecker) Check(context.Context) { c.n.Add(1) }

func TestRestartSuspendWatchChecksOnceBeforeTheFirstTick(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	tick := make(chan time.Time)
	c := &countingChecker{}
	done := make(chan struct{})
	go func() { runRestartSuspendWatch(ctx, c, tick); close(done) }()
	deadline := time.After(2 * time.Second)
	for c.n.Load() < 1 {
		select {
		case <-deadline:
			t.Fatal("no check at start")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	tick <- time.Now()
	for c.n.Load() < 2 {
		select {
		case <-deadline:
			t.Fatal("no check on the tick")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	cancel()
	<-done
}

func TestSelfUninstallResumesAnOwnSuspensionFirst(t *testing.T) {
	useTestGuard(t)
	var order []string
	origRelease, origPrepare, origResume := releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn
	t.Cleanup(func() {
		releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn = origRelease, origPrepare, origResume
	})
	restartSuspendBeforeUninstallFn = func(context.Context) error { order = append(order, "resume"); return nil }
	releaseIsolationForUninstallFn = func(*Heartbeat) error { order = append(order, "isolation"); return nil }
	prepareSelfUninstallFn = func(selfUninstallRequest) (bool, error) { return false, errors.New("stop here") }

	handleSelfUninstall(&Heartbeat{}, Command{ID: "cmd-u", Payload: map[string]any{}})
	if strings.Join(order, ",") != "resume,isolation" {
		t.Fatalf("order = %v, want the BitLocker resume before the teardown", order)
	}
}

// #13259 review: a switch-back that failed is reported in the command result,
// not only in the log.
func TestSelfUninstallResultReportsAFailedResume(t *testing.T) {
	useTestGuard(t)
	origRelease, origPrepare, origResume, origShutdown := releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn, scheduleSelfUninstallShutdownFn
	t.Cleanup(func() {
		releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn, scheduleSelfUninstallShutdownFn = origRelease, origPrepare, origResume, origShutdown
		selfUninstallInProgress.Store(false)
	})
	restartSuspendBeforeUninstallFn = func(context.Context) error { return errors.New("protection still reads as suspended") }
	releaseIsolationForUninstallFn = func(*Heartbeat) error { return nil }
	prepareSelfUninstallFn = func(selfUninstallRequest) (bool, error) { return false, nil }
	scheduleSelfUninstallShutdownFn = func(*Heartbeat) {}

	result := handleSelfUninstall(&Heartbeat{}, Command{ID: "cmd-u", Payload: map[string]any{}})
	if result.Status != "completed" || !strings.Contains(result.Stdout, "BitLocker protection could not be switched back on") {
		t.Fatalf("result = %+v, want a completed uninstall that names the failed BitLocker switch-back", result)
	}
}

func TestSelfUninstallGoesOnWhenTheResumeCannotBeVerified(t *testing.T) {
	useTestGuard(t)
	origRelease, origPrepare, origResume := releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn
	t.Cleanup(func() {
		releaseIsolationForUninstallFn, prepareSelfUninstallFn, restartSuspendBeforeUninstallFn = origRelease, origPrepare, origResume
	})
	restartSuspendBeforeUninstallFn = func(context.Context) error { return errors.New("protection still reads as suspended") }
	reached := false
	releaseIsolationForUninstallFn = func(*Heartbeat) error { reached = true; return nil }
	prepareSelfUninstallFn = func(selfUninstallRequest) (bool, error) { return false, errors.New("stop here") }

	handleSelfUninstall(&Heartbeat{}, Command{ID: "cmd-u", Payload: map[string]any{}})
	if !reached {
		t.Fatal("a resume that cannot be verified must not block the uninstall")
	}
}
