//go:build linux

package networkcontext

import (
	"context"
	"errors"
	"syscall"
)

// WatchChanges calls notify after a change of a link, an address or a route, until
// ctx is done.
func WatchChanges(ctx context.Context, notify func()) error {
	return watchChanges(ctx, nil, notify)
}

// WatchReports is WatchChanges that also counts each report in reports at the
// earliest moment, before notify runs: right after the read.
func WatchReports(ctx context.Context, reports *Reports, notify func()) error {
	return watchChanges(ctx, reports, notify)
}

func watchChanges(ctx context.Context, reports *Reports, notify func()) error {
	fd, e := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	if e != nil {
		return e
	}
	defer func() { _ = syscall.Close(fd) }()
	// Link/address/route notifications in the current namespace only.
	if e = syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: 1 | 0x10 | 0x40 | 0x100 | 0x400}); e != nil {
		return e
	}
	if e = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Usec: 100000}); e != nil {
		return e
	}
	b := make([]byte, 64*1024)
	for {
		if e = ctx.Err(); e != nil {
			return e
		}
		_, _, e = syscall.Recvfrom(fd, b, 0)
		if e == nil && reports != nil {
			reports.Mark()
		}
		if errors.Is(e, syscall.EAGAIN) || errors.Is(e, syscall.EINTR) {
			continue
		}
		if e != nil {
			return e
		}
		notify()
	}
}
