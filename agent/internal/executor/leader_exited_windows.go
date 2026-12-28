package executor

import (
	"errors"
	"os"
	"os/exec"

	"golang.org/x/sys/windows"
)

// leaderExited reports whether the process of a started command has ended,
// whether or not cmd.Wait knows by now.
func leaderExited(cmd *exec.Cmd) bool {
	if cmd == nil || cmd.Process == nil {
		return false
	}
	exited := false
	err := cmd.Process.WithHandle(func(handle uintptr) {
		event, waitErr := windows.WaitForSingleObject(windows.Handle(handle), 0)
		exited = waitErr == nil && event == windows.WAIT_OBJECT_0
	})
	return exited || errors.Is(err, os.ErrProcessDone)
}
