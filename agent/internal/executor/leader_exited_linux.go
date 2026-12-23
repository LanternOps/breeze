package executor

import (
	"errors"
	"os/exec"

	"golang.org/x/sys/unix"
)

// leaderExited reports whether the process of a started command has ended,
// whether or not cmd.Wait knows by now. It leaves it to cmd.Wait to reap it.
func leaderExited(cmd *exec.Cmd) bool {
	if cmd == nil || cmd.Process == nil {
		return false
	}
	for {
		var info unix.Siginfo // stays zero while the process runs
		err := unix.Waitid(unix.P_PID, cmd.Process.Pid, &info, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
		switch {
		case errors.Is(err, unix.EINTR):
			continue
		case errors.Is(err, unix.ECHILD):
			return true // reaped already
		default:
			return err == nil && info.Signo != 0
		}
	}
}
