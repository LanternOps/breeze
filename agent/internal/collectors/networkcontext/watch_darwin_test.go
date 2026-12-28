//go:build darwin

package networkcontext

import (
	"context"
	"encoding/binary"
	"errors"
	"net/netip"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The system sends every routing socket a copy of each answer, so a lookup of any
// program is a message for the watcher. It must read it and go on (#12484 was the
// same fault in the lookup).
func TestWatchOutlivesTheMessagesOfTheSystem(t *testing.T) {
	watchers := map[string]func(context.Context, *Reports) error{
		"WatchChanges": func(ctx context.Context, _ *Reports) error { return WatchChanges(ctx, func() {}) },
		"WatchReports": func(ctx context.Context, r *Reports) error { return WatchReports(ctx, r, func() {}) },
	}
	for name, watch := range watchers {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			ended := make(chan error, 1)
			go func() { ended <- watch(ctx, &Reports{}) }()
			until := time.Now().Add(time.Second)
			for time.Now().Before(until) {
				if _, err := lookupDarwinRoute(ctx, RouteLookupRequest{ContextKey: "darwin:default", Destination: netip.MustParseAddr("127.0.0.1")}, map[int]string{1: "lo0"}); err != nil {
					t.Fatalf("setup: the lookup that makes the message: %v", err)
				}
				select {
				case err := <-ended:
					t.Fatalf("the watcher ended: %v", err)
				case <-time.After(50 * time.Millisecond):
				}
			}
			cancel()
			select {
			case err := <-ended:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("err = %v", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("the watcher does not end with its context")
			}
		})
	}
}

// routeAdded is an rt_msghdr for a new route, without addresses.
func routeAdded(flags uint32) []byte {
	b := make([]byte, 92)
	binary.LittleEndian.PutUint16(b, uint16(len(b)))
	b[2], b[3] = rtmVersion, syscall.RTM_ADD
	binary.LittleEndian.PutUint32(b[8:], flags)
	return b
}

func TestWatchTellsOfAChange(t *testing.T) {
	for name, c := range map[string]struct {
		read          []byte
		told, counted bool
	}{
		"a new route":       {routeAdded(0), true, true},
		"a neighbour entry": {routeAdded(rtfLLInfo), false, false},
		"not readable":      {[]byte{9, 0, 1}, true, true},
	} {
		// An interrupted or empty wait does not end the watch.
		feed := func(t *testing.T) context.Context {
			ctx, cancel := context.WithCancel(t.Context())
			reads := 0
			previous := readRouteSocket
			readRouteSocket = func(_ int, b []byte) (int, error) {
				switch reads++; reads {
				case 1:
					return -1, syscall.EAGAIN
				case 2:
					return -1, syscall.EINTR
				case 3:
					return copy(b, c.read), nil
				}
				cancel()
				return -1, syscall.EAGAIN
			}
			t.Cleanup(func() { cancel(); readRouteSocket = previous })
			return ctx
		}
		t.Run("WatchChanges, "+name, func(t *testing.T) {
			told := false
			if err := WatchChanges(feed(t), func() { told = true }); !errors.Is(err, context.Canceled) || told != c.told {
				t.Fatalf("told = %v, err = %v", told, err)
			}
		})
		t.Run("WatchReports, "+name, func(t *testing.T) {
			var reports Reports
			if err := WatchReports(feed(t), &reports, func() {}); !errors.Is(err, context.Canceled) || (reports.Count() == 1) != c.counted {
				t.Fatalf("%d reports, err = %v", reports.Count(), err)
			}
		})
	}
}

// The watcher keeps its socket open as long as the agent runs.
func TestRouteSocketIsNotForChildren(t *testing.T) {
	fd, err := openRouteSocket()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = syscall.Close(fd) }()
	if flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil || flags&unix.FD_CLOEXEC == 0 {
		t.Fatalf("flags = %d, err = %v", flags, err)
	}
}
