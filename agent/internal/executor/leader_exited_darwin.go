package executor

import (
	"errors"
	"os/exec"

	"golang.org/x/sys/unix"
)

// szomb is SZOMB of <sys/proc.h>.
const szomb = 5

// leaderExited reports whether the process of a started command has ended,
// whether or not cmd.Wait has reaped it by now. A reaped one has to count too:
// a child that it left behind keeps the group alive, so the signal to the group
// would succeed (#15351). Its number is not given away as long as the group exists.
func leaderExited(cmd *exec.Cmd) bool {
	if cmd == nil || cmd.Process == nil {
		return false
	}
	if errors.Is(unix.Kill(cmd.Process.Pid, 0), unix.ESRCH) {
		return true // reaped already
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", cmd.Process.Pid)
	return err == nil && info.Proc.P_stat == szomb
}
