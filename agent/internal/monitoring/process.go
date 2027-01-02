package monitoring

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v3/process"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// maxProcessListAge bounds how old a list may be when a watch uses it. Watches
// run one after the other and a service check can block for seconds, so without
// it a late watch could miss a process that has come back since.
const maxProcessListAge = time.Second

// listPids is replaced in tests.
var listPids = process.Pids

// processList is the running processes by normalized name, read once and shared
// by the process watches of one check cycle. The zero value reads on first use.
//
// It holds names only. process.Processes also reads every process's create
// time, for which gopsutil rereads /proc/stat per process on Linux.
type processList struct {
	pids   map[string][]int32 // in pid order; nil when not read
	readAt time.Time
}

func (l *processList) read() error {
	l.pids = nil
	pids, err := listPids()
	if err != nil {
		return err
	}

	byName := make(map[string][]int32, len(pids))
	for _, pid := range pids {
		name, err := (&process.Process{Pid: pid}).Name()
		if err != nil {
			// A process that has exited since it was listed is not worth a warning.
			if exists, existsErr := process.PidExists(pid); existsErr == nil && exists {
				log.Warn("failed to read process name", "pid", pid, "error", err.Error())
			}
			continue
		}
		key := normalizeProcessName(name)
		byName[key] = append(byName[key], pid)
	}
	l.pids, l.readAt = byName, time.Now()
	return nil
}

// check looks for a process by name and reports its status + resource usage.
// A failed read is not kept, so it affects only the watch that met it.
func (l *processList) check(name string) CheckResult {
	fresh := l.pids == nil || time.Since(l.readAt) > maxProcessListAge
	for {
		if fresh {
			if err := l.read(); err != nil {
				return CheckResult{
					Status:  StatusError,
					Details: map[string]any{"error": err.Error()},
				}
			}
		}

		pids := l.pids[normalizeProcessName(name)]
		for _, pid := range pids {
			if p := openProcess(pid, name); p != nil {
				return runningResult(p, name)
			}
		}
		// Every match has exited since the list was read. It may have been
		// restarted under a new pid, so look once more before reporting it down.
		if fresh || len(pids) == 0 {
			return CheckResult{Status: StatusNotFound}
		}
		fresh = true
	}
}

// openProcess returns the process if pid still runs under name, or nil if it has
// exited or the pid now belongs to something else.
func openProcess(pid int32, name string) *process.Process {
	p, err := process.NewProcess(pid)
	if err != nil {
		return nil
	}
	if actual, err := p.Name(); err != nil || !matchesProcessName(actual, name) {
		return nil
	}
	return p
}

func runningResult(p *process.Process, name string) CheckResult {
	result := CheckResult{
		Status: StatusRunning,
		Pid:    int(p.Pid),
	}

	// Collect CPU usage (instantaneous — based on cumulative CPU time, not averaged over an interval)
	cpu, err := p.CPUPercent()
	if err != nil {
		log.Warn("failed to read CPU percent for process", "name", name, "pid", p.Pid, "error", err.Error())
	} else {
		result.CpuPercent = cpu
	}

	// Collect memory usage
	memInfo, err := p.MemoryInfo()
	if err != nil {
		log.Warn("failed to read memory info for process", "name", name, "pid", p.Pid, "error", err.Error())
	} else if memInfo != nil {
		result.MemoryMb = float64(memInfo.RSS) / (1024 * 1024)
	}

	return result
}

// matchesProcessName checks if a running process name matches the watch pattern.
// Supports exact match and .exe-agnostic match (e.g., "nginx" matches "nginx.exe" on Windows).
func matchesProcessName(actual, pattern string) bool {
	return normalizeProcessName(actual) == normalizeProcessName(pattern)
}

func normalizeProcessName(name string) string {
	return strings.TrimSuffix(strings.ToLower(name), ".exe")
}

// killProcess kills a process by name. For processes managed by a service manager
// (systemd, launchd), the manager will typically respawn the process automatically.
// For unmanaged processes, this effectively stops them permanently — there is no
// spawn/re-launch logic here.
func killProcess(name string) error {
	procs, err := process.Processes()
	if err != nil {
		return fmt.Errorf("failed to list processes: %w", err)
	}

	var found bool
	for _, p := range procs {
		pName, err := p.Name()
		if err != nil {
			log.Warn("failed to read process name during kill scan", "pid", p.Pid, "error", err.Error())
			continue
		}
		if matchesProcessName(pName, name) {
			if err := p.Kill(); err != nil {
				return fmt.Errorf("failed to kill process %s (PID %d): %w", name, p.Pid, err)
			}
			found = true
			break
		}
	}

	if !found {
		return fmt.Errorf("process %s not found", name)
	}

	return nil
}

// runCommand is a helper to run an OS command directly (no shell) with a 30-second timeout.
func runCommand(name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cmd := procspawn.CommandContext(ctx, name, args...)
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}
