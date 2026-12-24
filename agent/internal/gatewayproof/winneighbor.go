package gatewayproof

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
)

// This file sequences the Windows neighbour calls. It is untagged so the
// sequencing is tested on every OS; prove_windows.go supplies the iphlpapi
// calls.

// windowsMethodName is what the lab evidence calls this method; the trace and
// the lab harness print it.
const windowsMethodName = "W2-delete-resolve"

// neighborState mirrors NL_NEIGHBOR_STATE: 0 Unreachable, 1 Incomplete,
// 2 Probe, 3 Delay, 4 Stale, 5 Reachable, 6 Permanent. The trace prints the
// number.
type neighborState uint32

const (
	nlnsStale     neighborState = 4
	nlnsReachable neighborState = 5
	nlnsPermanent neighborState = 6
)

// Win32 codes the sequencing needs. An unanswered ResolveIpNetEntry2 returns
// 67, but only after about 3 seconds (seen in the lab), so with a shorter
// deadline it is the deadline that ends the call.
const (
	errBadNetName uint32 = 67   // ERROR_BAD_NET_NAME
	errNotFound   uint32 = 1168 // ERROR_NOT_FOUND: no neighbour entry
)

// iphlpError is a non-zero status from one iphlpapi call.
type iphlpError struct {
	call string
	code uint32
}

func (e *iphlpError) Error() string { return fmt.Sprintf("iphlpapi %s returned %d", e.call, e.code) }

// entryStatus reads the code of a get or a delete: whether the entry was there.
// A missing entry is not an error.
func entryStatus(call string, code uint32) (found bool, err error) {
	switch code {
	case 0:
		return true, nil
	case errNotFound:
		return false, nil
	}
	return false, &iphlpError{call: call, code: code}
}

// neighborResult is the row a successful resolve filled in.
type neighborResult struct {
	mac   []byte
	state neighborState
	// lastReachable is MIB_IPNET_ROW2.ReachabilityTime. It is traced only: it is
	// no proof of a new answer (the lab read 500 ms on a static entry too).
	lastReachable uint32
}

// neighborOps are the iphlpapi calls for one gateway on one interface. Each
// call builds its own row, so a call left running after a deadline shares no
// memory with the next.
type neighborOps interface {
	getEntry() (state neighborState, found bool, err error) // GetIpNetEntry2
	deleteEntry() error                                     // DeleteIpNetEntry2; no entry is not an error
	resolve() (neighborResult, error)                       // ResolveIpNetEntry2; blocks
}

// deleteAndResolve deletes the gateway's dynamic neighbour entry and has
// Windows resolve it again, so the MAC it returns was asked for during this
// call. The delete needs administrator rights (the agent runs as LocalSystem).
// While the entry is being replaced, a packet the machine sends to the gateway
// can be lost (one in several thousand calls in the lab).
//
// A permanent entry is never deleted or changed: Windows answers it from the
// table without asking the gateway, so there is no fresh answer and the result
// is ErrNoAnswer.
func deleteAndResolve(ctx context.Context, ops neighborOps) (net.HardwareAddr, error) {
	// Touch nothing in the neighbour table for a call that is already over.
	if err := ctx.Err(); err != nil {
		return nil, doneErr(err)
	}
	tracef(ctx, "method=%s", windowsMethodName)
	state, found, err := ops.getEntry()
	switch {
	case err != nil:
		return nil, err
	case found && state == nlnsPermanent:
		tracef(ctx, "get=0,state=%d,permanent_untouched", state)
		return nil, ErrNoAnswer
	case found:
		tracef(ctx, "get=0,state=%d", state)
		if err := ops.deleteEntry(); err != nil {
			return nil, err
		}
		tracef(ctx, "delete=0")
	default:
		tracef(ctx, "get=%d", errNotFound)
	}
	res, err := await(ctx, ops.resolve)
	var ie *iphlpError
	switch {
	case errors.As(err, &ie):
		tracef(ctx, "resolve=%d", ie.code)
		if ie.code == errBadNetName {
			return nil, ErrNoAnswer
		}
		return nil, err
	case err != nil:
		return nil, err
	}
	tracef(ctx, "resolve=0")
	tracef(ctx, "row_state=%d,reach_ms=%d", res.state, res.lastReachable)
	if len(res.mac) != 6 || !usableUnicastMAC(res.mac) {
		tracef(ctx, "len=%d", len(res.mac))
		return nil, fmt.Errorf("resolve returned no usable unicast hardware address (length %d)", len(res.mac))
	}
	return bytes.Clone(res.mac), nil
}

// await runs a blocking call in a goroutine and returns at the context's end
// without waiting for it; the call finishes in the background and its result
// is dropped (the channel is buffered, so the goroutine never blocks).
func await(ctx context.Context, call func() (neighborResult, error)) (neighborResult, error) {
	type outcome struct {
		res neighborResult
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		defer func() { // a panic here has no other way out than ending the agent
			if p := recover(); p != nil {
				done <- outcome{err: fmt.Errorf("neighbor call panicked: %T", p)}
			}
		}()
		res, err := call()
		done <- outcome{res, err}
	}()
	select {
	case o := <-done:
		return o.res, o.err
	case <-ctx.Done():
		tracef(ctx, "returned_at_deadline")
		return neighborResult{}, doneErr(ctx.Err())
	}
}
