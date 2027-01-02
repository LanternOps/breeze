//go:build !windows

package tunnel

import "syscall"

func systemErrnoKind(number syscall.Errno) errnoKind {
	switch number {
	case syscall.ETIMEDOUT:
		return errnoTimeout
	case syscall.ECONNREFUSED:
		return errnoRefused
	case syscall.ENETUNREACH, syscall.EHOSTUNREACH, syscall.ENETDOWN, syscall.EHOSTDOWN:
		return errnoUnreachable
	case syscall.ECONNRESET, syscall.ECONNABORTED, syscall.EPIPE, syscall.ENETRESET:
		return errnoClosed
	}
	return errnoOther
}
