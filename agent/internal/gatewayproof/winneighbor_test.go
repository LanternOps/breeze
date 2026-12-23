package gatewayproof

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// fakeOps records the order of neighbour operations and scripts their results.
type fakeOps struct {
	mu       sync.Mutex
	calls    []string
	state    neighborState
	found    bool
	getErr   error
	delErr   error
	result   neighborResult
	callErr  error
	block    chan struct{} // when set, resolve waits on it
	finished chan struct{} // closed when a blocked resolve returns
}

func (f *fakeOps) record(name string) {
	f.mu.Lock()
	f.calls = append(f.calls, name)
	f.mu.Unlock()
}

func (f *fakeOps) sequence() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.calls, " ")
}

func (f *fakeOps) getEntry() (neighborState, bool, error) {
	f.record("get")
	return f.state, f.found, f.getErr
}

func (f *fakeOps) deleteEntry() error {
	f.record("delete")
	return f.delErr
}

func (f *fakeOps) resolve() (neighborResult, error) {
	f.record("resolve")
	if f.block != nil {
		<-f.block
		defer close(f.finished)
	}
	return f.result, f.callErr
}

func okResult() neighborResult {
	return neighborResult{mac: []byte(gwMAC), state: nlnsReachable}
}

func runFake(t *testing.T, ops *fakeOps, timeout time.Duration) (net.HardwareAddr, string, error) {
	t.Helper()
	ctx, tr := withTrace(context.Background())
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	mac, err := deleteAndResolve(ctx, ops)
	return mac, tr.String(), err
}

func TestDeleteAndResolve_Sequence(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state neighborState
		found bool
		want  string
	}{
		{"stale entry is deleted first", nlnsStale, true, "get delete resolve"},
		{"reachable entry is deleted first", nlnsReachable, true, "get delete resolve"},
		{"no entry skips the delete", 0, false, "get resolve"},
	} {
		ops := &fakeOps{state: tc.state, found: tc.found, result: okResult()}
		mac, _, err := runFake(t, ops, time.Second)
		if err != nil || mac.String() != gwMAC.String() {
			t.Errorf("%s: %v, %v", tc.name, mac, err)
		}
		if got := ops.sequence(); got != tc.want {
			t.Errorf("%s: calls %q, want %q", tc.name, got, tc.want)
		}
	}
}

// A permanent (static) entry is never deleted: the OS will not ask the
// gateway, so there is no fresh answer.
func TestDeleteAndResolve_PermanentEntryIsNeverTouched(t *testing.T) {
	ops := &fakeOps{state: nlnsPermanent, found: true, result: okResult()}
	_, trace, err := runFake(t, ops, time.Second)
	if !errors.Is(err, ErrNoAnswer) {
		t.Errorf("err = %v, want ErrNoAnswer", err)
	}
	if got := ops.sequence(); got != "get" {
		t.Errorf("calls %q, want only the state read", got)
	}
	if !strings.Contains(trace, "permanent_untouched") {
		t.Errorf("trace %q does not record the permanent entry", trace)
	}
}

// Without a successful state read and delete there is nothing fresh to resolve:
// the call stops with the OS error (5 is ERROR_ACCESS_DENIED, what the delete
// returns without administrator rights), never with ErrNoAnswer.
func TestDeleteAndResolve_TableErrorStopsTheCall(t *testing.T) {
	denied := &iphlpError{call: "x", code: 5}
	for _, tc := range []struct {
		name string
		ops  *fakeOps
		want string
	}{
		{"read fails", &fakeOps{getErr: denied, result: okResult()}, "get"},
		{"delete fails", &fakeOps{state: nlnsStale, found: true, delErr: denied, result: okResult()}, "get delete"},
	} {
		mac, _, err := runFake(t, tc.ops, time.Second)
		if mac != nil || !errors.Is(err, denied) || errors.Is(err, ErrNoAnswer) {
			t.Errorf("%s: %v, %v; want the OS error", tc.name, mac, err)
		}
		if got := tc.ops.sequence(); got != tc.want {
			t.Errorf("%s: calls %q, want %q", tc.name, got, tc.want)
		}
	}
}

// The deadline ends the call at once; the blocked resolve finishes later by
// itself. synctest fails the test if that goroutine can never end.
func TestDeleteAndResolve_DeadlineWhileBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ops := &fakeOps{result: okResult(), block: make(chan struct{}), finished: make(chan struct{})}
		start := time.Now()
		mac, trace, err := runFake(t, ops, 150*time.Millisecond)
		if mac != nil || !errors.Is(err, ErrNoAnswer) {
			t.Errorf("got %v, %v; want ErrNoAnswer", mac, err)
		}
		if d := time.Since(start); d != 150*time.Millisecond {
			t.Errorf("returned after %v, want exactly the 150ms deadline", d)
		}
		if !strings.Contains(trace, "returned_at_deadline") {
			t.Errorf("trace %q does not record the deadline", trace)
		}
		close(ops.block) // the call finishes in the background
		<-ops.finished
	})
}

func TestDeleteAndResolve_CancelWhileBlocked(t *testing.T) {
	ops := &fakeOps{result: okResult(), block: make(chan struct{}), finished: make(chan struct{})}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	time.AfterFunc(50*time.Millisecond, cancel)
	_, err := deleteAndResolve(ctx, ops)
	cancel()
	if !errors.Is(err, context.Canceled) || errors.Is(err, ErrNoAnswer) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	close(ops.block)
	<-ops.finished
}

func TestDeleteAndResolve_ResultCodes(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		res        neighborResult
		noAnswer   bool
		traceNeeds string
	}{
		{"67 is no answer", &iphlpError{call: "resolve", code: errBadNetName}, neighborResult{}, true, "resolve=67"},
		{"5 is an error", &iphlpError{call: "resolve", code: 5}, neighborResult{}, false, "resolve=5"},
		{"31 is an error", &iphlpError{call: "resolve", code: 31}, neighborResult{}, false, "resolve=31"},
		{"short address is an error", nil, neighborResult{mac: []byte{1, 2, 3, 4}}, false, "len=4"},
		{"broadcast address is an error", nil, neighborResult{mac: []byte(mustMAC("ff:ff:ff:ff:ff:ff"))}, false, "len=6"},
	} {
		ops := &fakeOps{callErr: tc.err, result: tc.res}
		mac, trace, err := runFake(t, ops, time.Second)
		if mac != nil || err == nil {
			t.Errorf("%s: got %v, %v; want an error", tc.name, mac, err)
		}
		if errors.Is(err, ErrNoAnswer) != tc.noAnswer {
			t.Errorf("%s: errors.Is(err, ErrNoAnswer) = %v, want %v (err %v)", tc.name, !tc.noAnswer, tc.noAnswer, err)
		}
		if !strings.Contains(trace, tc.traceNeeds) {
			t.Errorf("%s: trace %q lacks %q", tc.name, trace, tc.traceNeeds)
		}
	}
}

// The trace of an answered call, in the form the evidence file quotes.
func TestDeleteAndResolve_Trace(t *testing.T) {
	res := okResult()
	res.lastReachable = 500
	ops := &fakeOps{state: nlnsReachable, found: true, result: res}
	_, trace, err := runFake(t, ops, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	const want = "method=W2-delete-resolve,get=0,state=5,delete=0,resolve=0,row_state=5,reach_ms=500"
	if trace != want {
		t.Errorf("trace %q\nwant  %q", trace, want)
	}
}

// A call whose context is already over touches nothing in the neighbour table.
func TestDeleteAndResolve_DoneContextTouchesNothing(t *testing.T) {
	ops := &fakeOps{state: nlnsStale, found: true, result: okResult()}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := deleteAndResolve(ctx, ops); !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	expired, cancel2 := context.WithDeadline(context.Background(), time.Unix(0, 0))
	defer cancel2()
	if _, err := deleteAndResolve(expired, ops); !errors.Is(err, ErrNoAnswer) {
		t.Errorf("expired err = %v, want ErrNoAnswer", err)
	}
	if got := ops.sequence(); got != "" {
		t.Errorf("calls %q, want none", got)
	}
}

// "No such entry" is the normal state of an unused gateway, not a failure.
func TestEntryStatus(t *testing.T) {
	if found, err := entryStatus("x", 0); !found || err != nil {
		t.Errorf("0: %v, %v; want found", found, err)
	}
	if found, err := entryStatus("x", 1168); found || err != nil {
		t.Errorf("1168: %v, %v; want not found and no error", found, err)
	}
	var ie *iphlpError
	if found, err := entryStatus("x", 5); found || !errors.As(err, &ie) || ie.code != 5 {
		t.Errorf("5: %v, %v; want the OS error", found, err)
	}
}

// The call runs in a goroutine of its own, where a panic would end the agent.
func TestAwait_PanicIsAnError(t *testing.T) {
	_, err := await(context.Background(), func() (neighborResult, error) { panic("fixture") })
	if err == nil || errors.Is(err, ErrNoAnswer) {
		t.Fatalf("a panicked call returned %v", err)
	}
}
