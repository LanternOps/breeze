// Package rtcguard wraps the callbacks this agent hands to pion, and the
// goroutines a desktop session starts itself, its banner and the log shipper
// included.
//
// pion calls its callbacks on goroutines of its own. A panic on any goroutine
// that does not recover it kills the whole process with Go's exit code 2. In a
// helper process that is also the code for "permanently rejected", which keeps
// the agent from starting the helper again for minutes. Every callback
// registered on a pion object and every session goroutine without a recover of
// its own therefore goes through Func, Func1 or Func2, and a helper process
// the agent's lifecycle manager watches installs a handler that ends it as a
// crash instead (SetPanicHandler). The standalone macOS desktop helper installs
// none: launchd starts it again whatever its exit code is.
//
// TestEveryPionCallbackIsGuarded and TestEverySessionGoroutineIsGuarded fail
// for a callback or a goroutine without the wrapper.
package rtcguard

import (
	"bytes"
	"runtime/debug"
	"sync/atomic"
)

// PanicHandler is told about a panic in the callback or goroutine named where.
// stack starts at the code that panicked. It is expected to end the process; if
// it returns, the panic goes on.
type PanicHandler func(where string, recovered any, stack []byte)

var panicHandler atomic.Pointer[PanicHandler]

// SetPanicHandler installs the process-wide handler; nil removes it. Only a
// helper process sets one. Without it a panic leaves the callback exactly as
// it would without the wrapper, which is what the agent's own process wants.
func SetPanicHandler(h PanicHandler) {
	if h == nil {
		panicHandler.Store(nil)
		return
	}
	panicHandler.Store(&h)
}

// Func guards a callback without an argument.
func Func(where string, fn func()) func() {
	return func() {
		defer report(where)
		fn()
	}
}

// Func1 guards a callback with one argument.
func Func1[T any](where string, fn func(T)) func(T) {
	return func(v T) {
		defer report(where)
		fn(v)
	}
}

// Func2 guards a function with two arguments.
func Func2[T, U any](where string, fn func(T, U)) func(T, U) {
	return func(v T, w U) {
		defer report(where)
		fn(v, w)
	}
}

// report must be deferred directly: recover works nowhere else.
func report(where string) {
	h := panicHandler.Load()
	if h == nil {
		return // not recovered, so the panic simply goes on
	}
	if r := recover(); r != nil {
		(*h)(where, r, stackFromPanic(debug.Stack()))
		panic(r)
	}
}

// stackFromPanic drops the frames of the recovery itself, so that the trace
// starts where the panic happened. The relay of helper logs to the agent keeps
// only the first bytes of a field.
func stackFromPanic(stack []byte) []byte {
	header, _, ok := bytes.Cut(stack, []byte("\n"))
	if !ok {
		return stack
	}
	_, rest, ok := bytes.Cut(stack, []byte("\npanic("))
	if !ok {
		return stack
	}
	// The rest of the panic frame's line, then its file line.
	for range 2 {
		if _, rest, ok = bytes.Cut(rest, []byte("\n")); !ok {
			return stack
		}
	}
	return append(append(bytes.Clone(header), '\n'), rest...)
}
