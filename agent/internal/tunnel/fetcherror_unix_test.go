//go:build !windows

package tunnel

import "syscall"

var platformErrnos = map[syscall.Errno]string{
	syscall.ECONNREFUSED: CodeTargetRefused,
	syscall.ENETUNREACH:  CodeTargetUnreachable,
	syscall.EHOSTUNREACH: CodeTargetUnreachable,
	syscall.EHOSTDOWN:    CodeTargetUnreachable,
	syscall.ENETDOWN:     CodeTargetUnreachable,
	syscall.ETIMEDOUT:    CodeTargetTimeout,
	syscall.ECONNRESET:   CodeTargetConnectionClosed,
}
