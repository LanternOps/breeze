//go:build darwin

package networkcontext

import (
	"context"
	"errors"
	"golang.org/x/net/route"
	"syscall"
)

// WatchChanges calls notify after a change of a link, an address or a route, until
// ctx is done. Neighbour entries are routes here, and a busy network makes them all
// the time; they do not call notify (RoutingChange). What cannot be read does.
func WatchChanges(ctx context.Context, notify func()) error {
	return watchChanges(ctx, nil, notify)
}

// WatchReports is WatchChanges that also counts each report in reports at the
// earliest moment, before notify runs: right after the read. Messages
// about neighbour entries are not counted (RoutingChange), but do call notify. A
// read that cannot be parsed does not end it.
func WatchReports(ctx context.Context, reports *Reports, notify func()) error {
	return watchChanges(ctx, reports, notify)
}

func watchChanges(ctx context.Context, reports *Reports, notify func()) error {
	fd, e := openRouteSocket()
	if e != nil {
		return e
	}
	defer func() { _ = syscall.Close(fd) }()
	if e = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Usec: 100000}); e != nil {
		return e
	}
	if reports != nil {
		// A sweep makes many neighbour messages at once, and the system drops what
		// does not fit without a word. The default is small.
		_ = syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_RCVBUF, 1<<20)
	}
	b := make([]byte, 64*1024)
	for {
		if e = ctx.Err(); e != nil {
			return e
		}
		n, e := readRouteSocket(fd, b)
		if e == nil && reports != nil && RoutingChange(b[:n]) {
			reports.Mark()
			notify() // also for a message that has no case below
		}
		if errors.Is(e, syscall.EAGAIN) || errors.Is(e, syscall.EINTR) {
			continue
		}
		if e != nil {
			return e
		}
		if reports == nil {
			if RoutingChange(b[:n]) {
				notify()
			}
			continue
		}
		messages, e := route.ParseRIB(route.RIBTypeRoute, b[:n])
		if e != nil {
			continue // it was counted
		}
		for _, m := range messages {
			switch v := m.(type) {
			case *route.InterfaceMessage, *route.InterfaceAddrMessage:
				notify()
			case *route.RouteMessage:
				if v.Type == syscall.RTM_ADD || v.Type == syscall.RTM_DELETE || v.Type == syscall.RTM_CHANGE {
					notify()
				}
			}
		}
	}
}
