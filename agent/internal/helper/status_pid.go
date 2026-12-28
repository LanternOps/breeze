package helper

import "errors"

// errSessionUnknown is returned when the session of a process cannot be told.
var errSessionUnknown = errors.New("process session unknown")

// stopStatusPIDLocked stops the process named by the session's status file. The
// session's user writes that file, so the PID counts only if the process runs
// in that same session; any other PID, or one whose session cannot be told, is
// left alone. The process is pinned from the session check until after the
// stop, so its PID cannot pass to another process in between (#2531). It
// reports whether the PID passed the check and was handed to the stop. Must be
// called with m.mu held.
func (m *Manager) stopStatusPIDLocked(state *sessionState) (bool, error) {
	owner, release, err := m.pinProcessFunc(state.pid)
	if err != nil {
		log.Debug("not stopping the process in the status file: its session is unknown",
			"session", state.key, "pid", state.pid, "error", err.Error())
		return false, nil
	}
	defer release()
	if state.key == "" || owner != state.key {
		log.Debug("not stopping the process in the status file: it runs in another session",
			"session", state.key, "pid", state.pid, "processSession", owner)
		return false, nil
	}
	_, err = m.stopIfOursFunc(state.pid, m.binaryPath)
	return true, err
}
