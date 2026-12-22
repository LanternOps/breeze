package agentapp

import (
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
	"github.com/breeze-rmm/agent/internal/userhelper"
)

// helperPanicExitCode tells the lifecycle manager that the helper crashed.
// Code 2 would tell it the helper was permanently rejected.
const helperPanicExitCode = 3

const (
	// helperPanicShipLimit bounds the last upload of a helper's own log
	// shipper. The shipper retries, and a server that does not answer must
	// not keep a crashed helper around.
	helperPanicShipLimit = 10 * time.Second
	// helperPanicRelayLimit bounds the wait for the agent to take the panic
	// record over IPC, on a helper without a shipper.
	helperPanicRelayLimit = 2 * time.Second
)

var helperPanicOnce sync.Once

// installHelperPanicExit makes a panic in a WebRTC callback end this process
// through exitOnHelperPanic. Only for a helper process: the agent's own
// process hosts the same callbacks and must not take this exit.
func installHelperPanicExit(name string, role ipc.HelperRole) {
	rtcguard.SetPanicHandler(func(where string, recovered any, stack []byte) {
		exitOnHelperPanic(name, role, where, recovered, stack)
	})
}

// exitOnHelperPanic reports a panic and exits with helperPanicExitCode.
// callback names the WebRTC callback it happened in, empty for the main
// goroutine. It does not return: a second panic meanwhile waits here for the
// first one's exit, so that it cannot cut its report short.
func exitOnHelperPanic(name string, role ipc.HelperRole, callback string, recovered any, stack []byte) {
	helperPanicOnce.Do(func() {
		// Deferred, so that a panic in the reporting cannot change the code.
		defer os.Exit(helperPanicExitCode)
		msg := "helper panic caught at top level"
		attrs := []any{
			"name", name,
			"role", role,
			"panic", fmt.Sprint(recovered),
			"stack", string(stack),
		}
		if callback != "" {
			msg = "helper panic caught in a WebRTC callback"
			attrs = append(attrs, "callback", callback)
		}
		log.Error(msg, attrs...)
		// Also write directly to stderr so the panic is in the on-disk panic
		// file regardless of the shipper state.
		fmt.Fprintf(os.Stderr, "helper panic: %v\n%s\n", recovered, stack)
		runAtMost(helperPanicShipLimit, logging.StopShipper) // flushes
		userhelper.FlushLogForwarding(helperPanicRelayLimit)
	})
}

// runAtMost runs fn and returns when it is done or limit has passed.
func runAtMost(limit time.Duration, fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(limit):
	}
}
