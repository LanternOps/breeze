package tunnel

import "syscall"

var platformErrnos = map[syscall.Errno]string{
	10061: CodeTargetRefused,
	10051: CodeTargetUnreachable,
	10065: CodeTargetUnreachable,
	10060: CodeTargetTimeout,
	10054: CodeTargetConnectionClosed,
}
