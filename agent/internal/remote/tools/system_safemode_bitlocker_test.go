package tools

import (
	"errors"
	"strings"
	"testing"
)

// fakeBCD records the safe-boot flag steps of a Safe Mode restart.
type fakeBCD struct {
	order    *[]string
	setErr   error
	clearErr error
	sets     int
	clears   int
}

func (f *fakeBCD) ops() safeModeOps {
	return safeModeOps{
		setFlag: func() error {
			f.sets++
			*f.order = append(*f.order, "flag")
			return f.setErr
		},
		clearFlag: func() error {
			f.clears++
			*f.order = append(*f.order, "clear")
			return f.clearErr
		},
	}
}

// #13259 review: the Safe Mode restart path with the key: suspend, then the
// safe-boot flag, then the shutdown.
func TestSafeModeSuspendsThenSetsFlagThenShutsDown(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	v.order = &order
	g := useBitLocker(t, v)
	bcd := &fakeBCD{order: &order}
	recordShutdowns(t, func() error { order = append(order, "shutdown"); return nil })
	result := rebootToSafeMode("cmd-3", map[string]any{"suspendBitLocker": true}, bcd.ops())
	if result.Status != "completed" || strings.Join(order, ",") != "suspend,flag,shutdown" {
		t.Fatalf("result=%+v order=%v, want suspend,flag,shutdown", result, order)
	}
	if !strings.Contains(result.Stdout, `"suspended"`) {
		t.Fatalf("result must carry the outcome: %s", result.Stdout)
	}
	if evs := g.PendingEvents(10); len(evs) != 1 || evs[0].Source != CmdRebootSafeMode || evs[0].Owner != "cmd-3" {
		t.Fatalf("events = %+v, want one from reboot_safe_mode owned by cmd-3", evs)
	}
}

func TestSafeModeRefusalLeavesFlagUntouched(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	v.statusErr = errors.New("access denied")
	useBitLocker(t, v)
	bcd := &fakeBCD{order: &order}
	calls := recordShutdowns(t, nil)
	result := rebootToSafeMode("cmd-3", map[string]any{"suspendBitLocker": true}, bcd.ops())
	if result.Status != "failed" || bcd.sets != 0 || len(calls()) != 0 {
		t.Fatalf("result=%+v sets=%d shutdowns=%v: a refusal must not set the flag or shut down", result, bcd.sets, calls())
	}
}

func TestSafeModeFlagFailureResumes(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	useBitLocker(t, v)
	bcd := &fakeBCD{order: &order, setErr: errors.New("bcdedit failed")}
	calls := recordShutdowns(t, nil)
	result := rebootToSafeMode("cmd-3", map[string]any{"suspendBitLocker": true}, bcd.ops())
	if result.Status != "failed" || v.resumes != 1 || len(calls()) != 0 || bcd.clears != 0 {
		t.Fatalf("result=%+v resumes=%d shutdowns=%v clears=%d: want the suspension resumed and no shutdown",
			result, v.resumes, calls(), bcd.clears)
	}
}

func TestSafeModeShutdownFailureClearsFlagAndResumes(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	useBitLocker(t, v)
	bcd := &fakeBCD{order: &order}
	recordShutdowns(t, func() error { order = append(order, "shutdown"); return errors.New("shutdown.exe failed") })
	result := rebootToSafeMode("cmd-3", map[string]any{"suspendBitLocker": true}, bcd.ops())
	if result.Status != "failed" || bcd.clears != 1 || v.resumes != 1 {
		t.Fatalf("result=%+v clears=%d resumes=%d: a failed shutdown must clear the flag and resume", result, bcd.clears, v.resumes)
	}
	if strings.Join(order, ",") != "flag,shutdown,clear" {
		t.Fatalf("order = %v", order)
	}
}

func TestSafeModeWithoutKeyNeverSuspends(t *testing.T) {
	useTestGuard(t)
	var order []string
	v := pinProtected()
	useBitLocker(t, v)
	bcd := &fakeBCD{order: &order}
	recordShutdowns(t, nil)
	result := rebootToSafeMode("cmd-3", map[string]any{}, bcd.ops())
	if result.Status != "completed" || v.suspends != 0 || strings.Contains(result.Stdout, "bitLocker") {
		t.Fatalf("result=%+v suspends=%d: no key, no step", result, v.suspends)
	}
}
