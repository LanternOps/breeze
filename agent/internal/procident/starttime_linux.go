package procident

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
)

// msPerTick converts the clock ticks of /proc/<pid>/stat to milliseconds. The
// kernel shows them to user space in USER_HZ, which is 100 per second.
const msPerTick = 1000 / 100

// startTime is when process pid started, in milliseconds since the machine
// booted. It is the kernel's own record (field 22 of /proc/<pid>/stat), so
// every read of one process gives the same value. gopsutil's CreateTime does
// not: it adds a boot time worked out as the wall clock minus the uptime,
// which moves by a second with rounding and by any amount with the clock.
func startTime(pid int32) (int64, error) {
	stat, err := os.ReadFile(filepath.Join(procDir(), strconv.Itoa(int(pid)), "stat"))
	if err != nil {
		return 0, err
	}
	ticks, err := parseStartTicks(stat)
	if err != nil {
		return 0, fmt.Errorf("procident: stat of process %d: %w", pid, err)
	}
	return ticks * msPerTick, nil
}

// procDir honours HOST_PROC as gopsutil does, so the start time and
// process.PidExists look at the same processes.
func procDir() string {
	if dir := os.Getenv("HOST_PROC"); dir != "" {
		return dir
	}
	return "/proc"
}

// parseStartTicks reads field 22, starttime, of a /proc/<pid>/stat line. Field
// 2 is the command name in brackets, which may itself hold spaces and
// brackets, so fields are counted from the last closing one.
func parseStartTicks(stat []byte) (int64, error) {
	end := bytes.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, errors.New("no command name")
	}
	const firstAfterName, startTimeField = 3, 22
	fields := bytes.Fields(stat[end+1:])
	if len(fields) <= startTimeField-firstAfterName {
		return 0, errors.New("no start time")
	}
	ticks, err := strconv.ParseInt(string(fields[startTimeField-firstAfterName]), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("start time: %w", err)
	}
	if ticks < 0 || ticks > math.MaxInt64/msPerTick {
		return 0, fmt.Errorf("start time out of range: %d", ticks)
	}
	return ticks, nil
}

// checkStored refuses a stored start time that no process of this boot can
// have, because it is later than now. An older build stored the time since the
// epoch; against a time since boot that would differ for a live process too.
func checkStored(createdMs int64) error {
	up, err := Uptime()
	if err != nil {
		return fmt.Errorf("procident: uptime: %w", err)
	}
	if createdMs > up.Milliseconds() {
		// No uptime in the text: callers log each distinct error once.
		return fmt.Errorf("procident: stored start time %d ms is later than the machine's uptime", createdMs)
	}
	return nil
}
