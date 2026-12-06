//go:build darwin

package tools

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

func listServicesOS(search, statusFilter string) ([]ServiceInfo, error) {
	// Use launchctl to list services
	cmd := procspawn.Command("launchctl", "list")
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("failed to list services: %w", err)
	}

	var all []ServiceInfo
	scanner := newBoundedScanner(string(output))

	// Skip header line
	if scanner.Scan() {
		// Header: PID	Status	Label
	}

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			continue
		}

		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}

		pid := fields[0]
		label := fields[len(fields)-1]

		status := "Stopped"
		if pid != "-" && pid != "0" {
			status = "Running"
		}

		all = append(all, ServiceInfo{
			Name:        label,
			DisplayName: label,
			Status:      status,
			StartupType: "Automatic", // launchd services are typically auto
		})
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("failed to parse launchctl list output: %w", err)
	}

	// Daemons installed in /Library/LaunchDaemons but not loaded (never
	// bootstrapped, or booted out by Stop) are listed as Stopped so they can
	// be started. Best effort: the loaded list stands on its own.
	all = append(all, launchdUnloadedDaemons(all, installedDaemonPlists(), launchdDisabledLabels())...)

	searchLower := strings.ToLower(search)
	services := make([]ServiceInfo, 0, len(all))
	for _, info := range all {
		if search != "" && !strings.Contains(strings.ToLower(info.Name), searchLower) {
			continue
		}
		if statusFilter != "" && !strings.EqualFold(info.Status, statusFilter) {
			continue
		}
		services = append(services, info)
	}
	return services, nil
}

// installedDaemonPlists maps label → plist path for /Library/LaunchDaemons.
// The label is read from the plist (it need not match the file name).
func installedDaemonPlists() map[string]string {
	paths, err := filepath.Glob(filepath.Join(launchdDaemonsDir, "*.plist"))
	if err != nil {
		servicesLog.Warn("could not list launch daemon plists", "error", err.Error())
		return nil
	}
	plists := make(map[string]string, len(paths))
	for _, p := range paths {
		out, err := procspawn.Command("plutil", "-extract", "Label", "raw", "-o", "-", p).Output()
		if err != nil {
			servicesLog.Debug("launch daemon plist has no readable Label", "path", p, "error", err.Error())
			continue
		}
		if label := strings.TrimSpace(string(out)); label != "" {
			plists[label] = p
		}
	}
	return plists
}

func launchdDisabledLabels() map[string]bool {
	out, err := procspawn.Command("launchctl", "print-disabled", "system").Output()
	if err != nil {
		servicesLog.Warn("launchctl print-disabled failed; unloaded daemons are reported Automatic", "error", err.Error())
		return nil
	}
	return parseLaunchctlPrintDisabled(string(out))
}

// daemonPlistFor finds the /Library/LaunchDaemons plist whose Label is label,
// trying <label>.plist first.
func daemonPlistFor(label string) (string, bool) {
	direct := filepath.Join(launchdDaemonsDir, label+".plist")
	if out, err := procspawn.Command("plutil", "-extract", "Label", "raw", "-o", "-", direct).Output(); err == nil && strings.TrimSpace(string(out)) == label {
		return direct, true
	}
	p, ok := installedDaemonPlists()[label]
	return p, ok
}

// loadedLaunchdJob reports the loaded job for label, or false when launchd
// has no such job in the system domain.
func loadedLaunchdJob(label string) (launchdJob, bool) {
	out, err := procspawn.Command("launchctl", "print", "system/"+label).Output()
	if err != nil {
		return launchdJob{}, false
	}
	return parseLaunchctlPrint(string(out)), true
}

func getServiceOS(name string) (*ServiceInfo, error) {
	// Get service info using launchctl
	cmd := procspawn.Command("launchctl", "print", "system/"+name)
	output, err := cmd.Output()
	if err != nil {
		// Try user domain
		cmd = procspawn.Command("launchctl", "print", "gui/"+name)
		output, err = cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("service not found: %w", err)
		}
	}

	// Parse output for status
	status := "Unknown"
	if strings.Contains(string(output), "state = running") {
		status = "Running"
	} else if strings.Contains(string(output), "state = waiting") {
		status = "Stopped"
	}

	return &ServiceInfo{
		Name:        name,
		DisplayName: name,
		Status:      status,
		StartupType: "Automatic",
	}, nil
}

func startServiceOS(name string) error {
	if _, loaded := loadedLaunchdJob(name); loaded {
		out, err := procspawn.Command("launchctl", "kickstart", "-k", "system/"+name).CombinedOutput()
		if err != nil {
			return serviceCommandError("start", err, out)
		}
		return nil
	}

	// Not loaded: bootstrap it from its plist. bootstrap, unlike `load -w`,
	// leaves a persistent disable in place (launchd then refuses, and says so).
	plist, ok := daemonPlistFor(name)
	if !ok {
		return fmt.Errorf("failed to start service: %s is not loaded and no plist for it was found in %s", name, launchdDaemonsDir)
	}
	if out, err := procspawn.Command("launchctl", "bootstrap", "system", plist).CombinedOutput(); err != nil {
		return serviceCommandError("start", err, out)
	}
	// A job without RunAtLoad is loaded but idle after bootstrap; kickstart
	// runs it (and is a no-op for one already running).
	if out, err := procspawn.Command("launchctl", "kickstart", "system/"+name).CombinedOutput(); err != nil {
		return serviceCommandError("start", err, out)
	}
	return nil
}

func stopServiceOS(name string) error {
	job, loaded := loadedLaunchdJob(name)
	if loaded {
		switch launchdStopPlan(job) {
		case launchdStopBootout:
			out, err := procspawn.Command("launchctl", "bootout", "system/"+name).CombinedOutput()
			if err != nil {
				return serviceCommandError("stop", err, out)
			}
			return nil
		case launchdStopRefuse:
			return fmt.Errorf("cannot stop %s: launchd keeps it running (KeepAlive) and restarts it after a stop, and its plist is not in %s, so it cannot be unloaded and started again from here", name, launchdDaemonsDir)
		}
	}

	cmd := procspawn.Command("launchctl", "kill", "SIGTERM", "system/"+name)
	if err := cmd.Run(); err != nil {
		// Fall back to unload
		out, err := procspawn.Command("launchctl", "unload", fmt.Sprintf("/Library/LaunchDaemons/%s.plist", name)).CombinedOutput()
		if err != nil {
			return serviceCommandError("stop", err, out)
		}
	}
	return nil
}

func restartServiceOS(name string) error {
	// kickstart -k kills the running instance and starts it again, the one
	// restart launchd gives KeepAlive and plain jobs alike.
	if _, loaded := loadedLaunchdJob(name); loaded {
		out, err := procspawn.Command("launchctl", "kickstart", "-k", "system/"+name).CombinedOutput()
		if err != nil {
			return serviceCommandError("restart", err, out)
		}
		return nil
	}
	return startServiceOS(name)
}
