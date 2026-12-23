//go:build !linux && !darwin && !windows

package executor

import "os/exec"

// leaderExited is not known here: a kill of a process that has just ended counts
// as a kill.
func leaderExited(*exec.Cmd) bool { return false }
