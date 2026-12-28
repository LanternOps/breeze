package executor

import (
	"os/exec"

	"golang.org/x/sys/unix"
)

// szomb is SZOMB of <sys/proc.h>.
const szomb = 5

// leaderExited reports whether the process of a started command has ended and
// waits for cmd.Wait to reap it. For one that is reaped already it is false: the
// signal to its group says so.
func leaderExited(cmd *exec.Cmd) bool {
	if cmd == nil || cmd.Process == nil {
		return false
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", cmd.Process.Pid)
	return err == nil && info.Proc.P_stat == szomb
}
