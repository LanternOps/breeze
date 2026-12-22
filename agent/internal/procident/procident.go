// Package procident names one process instance and the current boot, in a form
// that survives a restart of the process asking.
//
// A Ref is a process id plus the process's creation time, so an id the OS has
// reused for a new process is not mistaken for the old one. Uptime is the
// time since the machine booted, read from a counter the wall clock does not
// move, so "has the machine restarted since" is answered without trusting the
// clock.
package procident

import (
	"errors"
	"os"
	"time"

	"github.com/shirou/gopsutil/v3/host"
	"github.com/shirou/gopsutil/v3/process"
)

// Ref is one process instance.
type Ref struct {
	PID int32 `json:"pid"`
	// CreatedMs is the creation time in milliseconds since the epoch, as the OS
	// reports it. Zero means it could not be read; Alive then trusts the id
	// alone, which can only answer "alive" for a reused id, the safe direction.
	CreatedMs int64 `json:"createdMs,omitempty"`
}

// Self is the calling process.
func Self() (Ref, error) {
	return Of(int32(os.Getpid()))
}

// Of reads the creation time of process pid. It is called right after the
// caller started pid, while the caller still holds it, so the id cannot have
// been reused yet. A creation time that cannot be read is left zero and
// returned with the error.
func Of(pid int32) (Ref, error) {
	ref := Ref{PID: pid}
	if pid <= 0 {
		return ref, errors.New("procident: no process id")
	}
	p, err := process.NewProcess(pid)
	if err != nil {
		return ref, err
	}
	created, err := p.CreateTime()
	if err != nil {
		return ref, err
	}
	ref.CreatedMs = created
	return ref, nil
}

// Alive reports whether r is still running. An error means it could not be
// told, and the answer that comes with it is true: a caller that frees
// something when the process is gone must see the process exit, not fail to
// look.
func Alive(r Ref) (bool, error) {
	if r.PID <= 0 {
		return true, errors.New("procident: no process id")
	}
	exists, err := process.PidExists(r.PID)
	if err != nil {
		return true, err
	}
	if !exists {
		return false, nil
	}
	if r.CreatedMs == 0 {
		return true, nil
	}
	p, err := process.NewProcess(r.PID)
	if errors.Is(err, process.ErrorProcessNotRunning) {
		return false, nil
	}
	if err != nil {
		return true, err
	}
	created, err := p.CreateTime()
	if err != nil {
		return true, err
	}
	return created == r.CreatedMs, nil
}

// Uptime is the time since the machine booted. On Windows it is
// GetTickCount64, which a clock change does not move. A restart resets it, so
// an uptime lower than one recorded earlier means the machine has restarted
// since the record.
func Uptime() (time.Duration, error) {
	secs, err := host.Uptime()
	if err != nil {
		return 0, err
	}
	return time.Duration(secs) * time.Second, nil
}
