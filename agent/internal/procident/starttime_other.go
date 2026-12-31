//go:build !linux

package procident

import "github.com/shirou/gopsutil/v3/process"

// startTime is when process pid started, in milliseconds since the epoch. The
// OS stores it with the process, so every read gives the same value.
func startTime(pid int32) (int64, error) {
	p, err := process.NewProcess(pid)
	if err != nil {
		return 0, err
	}
	return p.CreateTime()
}

// checkStored accepts every stored start time: its meaning never changed here.
func checkStored(int64) error { return nil }
