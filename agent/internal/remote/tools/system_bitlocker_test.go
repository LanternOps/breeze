package tools

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

// ---- a scripted BitLocker volume behind a real restartsuspend guard ----------

type bitlockerFake struct {
	mu        sync.Mutex
	st        restartsuspend.Status
	statusErr error
	suspends  int
	resumes   int
	order     *[]string
}

func (v *bitlockerFake) Status(context.Context) (restartsuspend.Status, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.st, v.statusErr
}

func (v *bitlockerFake) Suspend(_ context.Context, count int) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.suspends++
	if v.order != nil {
		*v.order = append(*v.order, "suspend")
	}
	v.st.Suspended, v.st.Protected, v.st.Remaining = true, false, count
	return nil
}

func (v *bitlockerFake) Resume(context.Context) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.resumes++
	v.st.Suspended, v.st.Protected, v.st.Remaining = false, true, 0
	return nil
}

type memFiles struct {
	mu    sync.Mutex
	files map[string][]byte
}

func (s *memFiles) ReadFile(name string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.files[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return b, nil
}
func (s *memFiles) WriteFile(name string, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[name] = append([]byte(nil), data...)
	return nil
}
func (s *memFiles) Remove(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, name)
	return nil
}

func useBitLocker(t *testing.T, v *bitlockerFake) *restartsuspend.Guard {
	t.Helper()
	n := 0
	g := restartsuspend.New(restartsuspend.Deps{
		Volume:        v,
		Store:         &memFiles{files: map[string][]byte{}},
		Now:           time.Now,
		BootSeq:       func() (uint64, bool) { return 7, true },
		RebootPending: func() (bool, error) { return false, nil },
		GuardHeld:     func() (bool, error) { return false, nil },
		InSafeMode:    func() bool { return false },
		NewID:         func() string { n++; return fmt.Sprintf("id-%d", n) },
	})
	previous := restartsuspend.Default()
	restartsuspend.SetDefault(g)
	t.Cleanup(func() { restartsuspend.SetDefault(previous) })
	return g
}

func pinProtected() *bitlockerFake {
	return &bitlockerFake{st: restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: true}}
}

// ---- ParsePayloadTrue ---------------------------------------------------------

func TestParsePayloadTrue(t *testing.T) {
	cases := []struct {
		name    string
		payload map[string]any
		want    bool
		wantErr bool
	}{
		{"absent", map[string]any{}, false, false},
		{"nil payload", nil, false, false},
		{"null", map[string]any{"suspendBitLocker": nil}, false, false},
		{"true", map[string]any{"suspendBitLocker": true}, true, false},
		{"false is malformed", map[string]any{"suspendBitLocker": false}, false, true},
		{"string", map[string]any{"suspendBitLocker": "true"}, false, true},
		{"number", map[string]any{"suspendBitLocker": 1}, false, true},
	}
	for _, c := range cases {
		got, err := ParsePayloadTrue(c.payload, "suspendBitLocker")
		if got != c.want || (err != nil) != c.wantErr {
			t.Errorf("%s: got (%v, %v), want (%v, err=%v)", c.name, got, err, c.want, c.wantErr)
		}
	}
}

func TestParsePayloadTrueErrorNamesTheReceivedType(t *testing.T) {
	cases := []struct {
		name string
		raw  any
		want string
	}{
		{"string true", "true", "got string true"},
		{"number as decoded from JSON", float64(1), "got float64 1"},
		{"false", false, "got bool false"},
	}
	for _, c := range cases {
		_, err := ParsePayloadTrue(map[string]any{"suspendBitLocker": c.raw}, "suspendBitLocker")
		if err == nil {
			t.Fatalf("%s: expected an error", c.name)
		}
		if !strings.Contains(err.Error(), "must be the boolean true when present") || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: error %q does not contain %q", c.name, err.Error(), c.want)
		}
	}
}

// ---- reboot --------------------------------------------------------------------

func TestRebootWithoutKeyIsUnchanged(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	useBitLocker(t, v)
	calls := recordShutdowns(t, nil)
	result := RebootAs("cmd-1", map[string]any{"delay": 0})
	if result.Status != "completed" || len(calls()) != 1 {
		t.Fatalf("result=%+v calls=%v", result, calls())
	}
	if v.suspends != 0 || strings.Contains(result.Stdout, "bitLocker") {
		t.Fatalf("no key: no step and no bitLocker member (suspends=%d stdout=%s)", v.suspends, result.Stdout)
	}
}

func TestRebootSuspendsBeforeTheShutdown(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	v.order = &order
	g := useBitLocker(t, v)
	recordShutdowns(t, func() error { order = append(order, "shutdown"); return nil })
	result := RebootAs("cmd-1", map[string]any{"suspendBitLocker": true})
	if result.Status != "completed" {
		t.Fatalf("result = %+v", result)
	}
	if strings.Join(order, ",") != "suspend,shutdown" {
		t.Fatalf("order = %v, want suspend before shutdown", order)
	}
	if !strings.Contains(result.Stdout, `"suspended"`) {
		t.Fatalf("result must carry the outcome: %s", result.Stdout)
	}
	evs := g.PendingEvents(10)
	if len(evs) != 1 || evs[0].Owner != "cmd-1" || evs[0].Source != CmdReboot {
		t.Fatalf("events = %+v, want one owned by cmd-1 from reboot", evs)
	}
}

func TestRebootRefusedWhenBitLockerCannotBeRead(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	v.statusErr = errors.New("access denied")
	useBitLocker(t, v)
	calls := recordShutdowns(t, nil)
	result := RebootAs("cmd-1", map[string]any{"suspendBitLocker": true})
	if result.Status != "failed" || len(calls()) != 0 || !strings.Contains(result.Error, "BitLocker") {
		t.Fatalf("want a refusal mentioning BitLocker and no shutdown: result=%+v calls=%v", result, calls())
	}
}

func TestRebootRejectsDelayWithSuspend(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	useBitLocker(t, v)
	calls := recordShutdowns(t, nil)
	result := RebootAs("cmd-1", map[string]any{"suspendBitLocker": true, "delay": 5})
	if result.Status != "failed" || len(calls()) != 0 || v.suspends != 0 {
		t.Fatalf("delay with suspend must be refused before any step: result=%+v calls=%v suspends=%d", result, calls(), v.suspends)
	}
}

func TestRebootMalformedKeyRefuses(t *testing.T) {
	useTestGuard(t)
	useBitLocker(t, pinProtected())
	calls := recordShutdowns(t, nil)
	result := RebootAs("cmd-1", map[string]any{"suspendBitLocker": "yes"})
	if result.Status != "failed" || len(calls()) != 0 {
		t.Fatalf("malformed key must refuse: result=%+v calls=%v", result, calls())
	}
}

func TestRebootShutdownFailureRollsBack(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	useBitLocker(t, v)
	recordShutdowns(t, func() error { return errors.New("shutdown.exe failed") })
	result := RebootAs("cmd-1", map[string]any{"suspendBitLocker": true})
	if result.Status != "failed" || v.resumes != 1 {
		t.Fatalf("a failed shutdown must roll back the suspension: result=%+v resumes=%d", result, v.resumes)
	}
}

// ---- force reboot --------------------------------------------------------------

func TestForceRebootSuspendsThenRestarts(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	v.order = &order
	useBitLocker(t, v)
	recordShutdowns(t, func() error { order = append(order, "shutdown"); return nil })
	result := ForceRebootAs("cmd-2", map[string]any{"suspendBitLocker": true})
	if result.Status != "completed" || strings.Join(order, ",") != "suspend,shutdown" {
		t.Fatalf("result=%+v order=%v", result, order)
	}
}

func TestForceRebootRefusedWhenBitLockerCannotBeRead(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	v.statusErr = errors.New("access denied")
	useBitLocker(t, v)
	calls := recordShutdowns(t, nil)
	result := ForceRebootAs("cmd-2", map[string]any{"suspendBitLocker": true})
	if result.Status != "failed" || len(calls()) != 0 {
		t.Fatalf("result=%+v calls=%v", result, calls())
	}
}

func TestForceRebootWithoutKeyIsUnchanged(t *testing.T) {
	useTestGuard(t)
	v := pinProtected()
	useBitLocker(t, v)
	calls := recordShutdowns(t, nil)
	result := ForceRebootAs("cmd-2", nil)
	if result.Status != "completed" || len(calls()) != 1 || v.suspends != 0 {
		t.Fatalf("result=%+v calls=%v suspends=%d", result, calls(), v.suspends)
	}
}
