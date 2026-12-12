//go:build darwin

package tools

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/wire"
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
	all = append(all, launchdUnloadedDaemons(all, installedDaemonPlists(), launchdDisabledOverrides())...)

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

// readDaemonPlist reads a launch daemon plist. A plist that plutil cannot
// turn into JSON (it holds <date> or <data> values) still yields its Label.
func readDaemonPlist(p string) (daemonPlist, bool) {
	out, err := procspawn.Command("plutil", "-convert", "json", "-o", "-", p).Output()
	if err == nil {
		plist, parseErr := parseDaemonPlistJSON(p, out)
		if parseErr == nil {
			return plist, true
		}
		err = parseErr
	}
	labelOut, labelErr := procspawn.Command("plutil", "-extract", "Label", "raw", "-o", "-", p).Output()
	label := strings.TrimSpace(string(labelOut))
	if labelErr != nil || label == "" {
		servicesLog.Warn("launch daemon plist is unreadable; it is not listed", "path", p, "error", err.Error())
		return daemonPlist{}, false
	}
	servicesLog.Warn("launch daemon plist read for its Label only; KeepAlive, RunAtLoad and Disabled are unknown", "path", p, "error", err.Error())
	return daemonPlist{Label: label, Path: p, Partial: true}, true
}

// installedDaemonPlists maps label → plist for /Library/LaunchDaemons. The
// label is read from the plist (it need not match the file name).
func installedDaemonPlists() map[string]daemonPlist {
	paths, err := filepath.Glob(filepath.Join(launchdDaemonsDir, "*.plist"))
	if err != nil {
		servicesLog.Warn("could not list launch daemon plists", "error", err.Error())
		return nil
	}
	plists := make(map[string]daemonPlist, len(paths))
	for _, p := range paths {
		if plist, ok := readDaemonPlist(p); ok {
			plists[plist.Label] = plist
		}
	}
	return plists
}

// launchdDisabledOverrides is `launchctl print-disabled system`: label →
// disabled, for the jobs that have an override.
func launchdDisabledOverrides() map[string]bool {
	out, err := procspawn.Command("launchctl", "print-disabled", "system").Output()
	if err != nil {
		servicesLog.Warn("launchctl print-disabled failed; unloaded daemons use their plist's Disabled key", "error", err.Error())
		return nil
	}
	return parseLaunchctlPrintDisabled(string(out))
}

// daemonPlistFor finds the /Library/LaunchDaemons plist whose Label is label,
// trying <label>.plist first.
func daemonPlistFor(label string) (daemonPlist, bool) {
	direct := filepath.Join(launchdDaemonsDir, label+".plist")
	if _, err := os.Stat(direct); err == nil {
		if plist, ok := readDaemonPlist(direct); ok && plist.Label == label {
			return plist, true
		}
	}
	plist, ok := installedDaemonPlists()[label]
	return plist, ok
}

// loadedLaunchdJob reports the loaded job for label. loaded is false only
// when launchd says it has no such job; any other `launchctl print` failure
// is returned as an error, never taken to mean "not loaded".
func loadedLaunchdJob(label string) (job launchdJob, loaded bool, err error) {
	out, runErr := procspawn.Command("launchctl", "print", "system/"+label).CombinedOutput()
	if runErr != nil {
		if launchctlPrintNotFound(string(out)) {
			return launchdJob{}, false, nil
		}
		return launchdJob{}, false, serviceCommandError("inspect", runErr, out)
	}
	return parseLaunchctlPrint(string(out)), true, nil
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
	_, loaded, err := loadedLaunchdJob(name)
	if err != nil {
		return err
	}
	if loaded {
		// Plain kickstart: starts an idle job, leaves a running one alone
		// (-k would kill and restart it; that is Restart).
		out, err := procspawn.Command("launchctl", "kickstart", "system/"+name).CombinedOutput()
		if err != nil {
			return serviceCommandError("start", err, out)
		}
		return nil
	}

	// Not loaded: bootstrap it from its plist. bootstrap, unlike `load -w`,
	// leaves a persistent disable in place, so a disabled daemon is refused
	// here with the reason rather than by launchd with an I/O error.
	plist, ok := daemonPlistFor(name)
	if !ok {
		return fmt.Errorf("failed to start service: %s is not loaded and no plist for it was found in %s", name, launchdDaemonsDir)
	}
	if launchdDaemonDisabled(plist, launchdDisabledOverrides()) {
		return fmt.Errorf("failed to start service: %s is disabled in launchd and will not load; enable it on the device first (launchctl enable system/%s)", name, name)
	}
	if out, err := procspawn.Command("launchctl", "bootstrap", "system", plist.Path).CombinedOutput(); err != nil {
		return serviceCommandError("start", err, out)
	}
	job, loaded, err := loadedLaunchdJob(name)
	if err != nil {
		return err
	}
	if !loaded {
		return fmt.Errorf("failed to start service: launchd did not load %s from %s", name, plist.Path)
	}
	if !launchdStartNeedsKickstart(plist, job.Running) {
		return nil
	}
	if out, err := procspawn.Command("launchctl", "kickstart", "system/"+name).CombinedOutput(); err != nil {
		return serviceCommandError("start", err, out)
	}
	return nil
}

func stopServiceOS(name string) error {
	job, loaded, err := loadedLaunchdJob(name)
	if err != nil {
		return err
	}
	if !loaded {
		return fmt.Errorf("failed to stop service: %s is not loaded", name)
	}
	var installed *daemonPlist
	if plist, ok := daemonPlistFor(name); ok {
		installed = &plist
	}
	switch launchdStopPlan(job, installed) {
	case launchdStopBootout:
		out, err := procspawn.Command("launchctl", "bootout", "system/"+name).CombinedOutput()
		if err != nil {
			return serviceCommandError("stop", err, out)
		}
		return nil
	case launchdStopRefuse:
		return errorCodef(wire.ErrCodeProtectedService, "cannot stop %s: launchd keeps it running (KeepAlive) and restarts it after a stop, and the plist it was loaded from is not installed in %s, so it cannot be unloaded and started again from here", name, launchdDaemonsDir)
	}

	// A plain job: signal it. No unload fallback: unloading a job that is
	// merely idle would silently stop its schedule until the next boot.
	if !job.Running {
		return fmt.Errorf("failed to stop service: %s is not running", name)
	}
	out, err := procspawn.Command("launchctl", "kill", "SIGTERM", "system/"+name).CombinedOutput()
	if err != nil {
		return serviceCommandError("stop", err, out)
	}
	return nil
}

func restartServiceOS(name string) error {
	_, loaded, err := loadedLaunchdJob(name)
	if err != nil {
		return err
	}
	// kickstart -k kills the running instance and starts it again, the one
	// restart launchd gives KeepAlive and plain jobs alike.
	if loaded {
		out, err := procspawn.Command("launchctl", "kickstart", "-k", "system/"+name).CombinedOutput()
		if err != nil {
			return serviceCommandError("restart", err, out)
		}
		return nil
	}
	return startServiceOS(name)
}
