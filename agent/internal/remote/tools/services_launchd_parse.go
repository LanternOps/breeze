package tools

import (
	"encoding/json"
	"fmt"
	"path"
	"sort"
	"strings"
)

// Tag-free so every platform's CI runs the launchd table tests;
// services_darwin.go only runs launchctl/plutil and hands the output here.

// launchdJob is what `launchctl print system/<label>` says about a loaded job.
type launchdJob struct {
	Path      string
	KeepAlive bool
}

// parseLaunchctlPrint reads the job's own top-level keys (one tab deep) from
// `launchctl print system/<label>`; nested blocks are indented further.
func parseLaunchctlPrint(output string) launchdJob {
	var job launchdJob
	for _, line := range strings.Split(output, "\n") {
		if !strings.HasPrefix(line, "\t") || strings.HasPrefix(line, "\t\t") {
			continue
		}
		key, value, ok := strings.Cut(strings.TrimSpace(line), " = ")
		if !ok {
			continue
		}
		switch key {
		case "path":
			job.Path = value
		case "properties":
			for _, prop := range strings.Split(value, "|") {
				if strings.TrimSpace(prop) == "keepalive" {
					job.KeepAlive = true
				}
			}
		}
	}
	return job
}

type launchdStopAction int

const (
	launchdStopKill launchdStopAction = iota
	launchdStopBootout
	launchdStopRefuse
)

// launchdDaemonsDir is where Start finds a daemon's plist to bootstrap it.
const launchdDaemonsDir = "/Library/LaunchDaemons"

// launchdStopPlan decides how Stop handles a loaded job. A signal stops a
// plain job, but launchd relaunches a KeepAlive job at once, so Stop would
// report success and change nothing. Booting the job out is the stop launchd
// honours for it; it lasts until the next boot (or Start), like a Windows
// service stop. Start can bootstrap the job again only from a plist in
// /Library/LaunchDaemons, so a KeepAlive job loaded from anywhere else
// (Apple's own daemons, app bundles) is refused rather than unloaded with no
// way back from this tool.
//
// plist is the installed /Library/LaunchDaemons plist carrying the job's
// label (nil if none). It must be the very file the job was loaded from:
// if that plist was deleted or now names another label, Start would have
// nothing to load. It also catches a conditional KeepAlive (a dict such as
// SuccessfulExit or PathState), which `launchctl print` does not always mark.
func launchdStopPlan(job launchdJob, plist *daemonPlist) launchdStopAction {
	restorable := plist != nil && job.Path != "" && plist.Path == job.Path && path.Dir(job.Path) == launchdDaemonsDir
	keepAlive := job.KeepAlive || (restorable && plist.KeepAlive)
	if !keepAlive {
		return launchdStopKill
	}
	if restorable {
		return launchdStopBootout
	}
	return launchdStopRefuse
}

// daemonPlist is what a /Library/LaunchDaemons plist says about its job.
type daemonPlist struct {
	Label     string
	Path      string
	Disabled  bool
	KeepAlive bool
	RunAtLoad bool
}

// parseDaemonPlistJSON reads `plutil -convert json -o - <path>` output.
// KeepAlive is true for `true` and for a non-empty dict of conditions.
func parseDaemonPlistJSON(plistPath string, data []byte) (daemonPlist, error) {
	var raw struct {
		Label     string          `json:"Label"`
		Disabled  bool            `json:"Disabled"`
		RunAtLoad bool            `json:"RunAtLoad"`
		KeepAlive json.RawMessage `json:"KeepAlive"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return daemonPlist{}, err
	}
	if raw.Label == "" {
		return daemonPlist{}, fmt.Errorf("plist %s has no Label", plistPath)
	}
	keepAlive := false
	var asBool bool
	var asDict map[string]json.RawMessage
	if json.Unmarshal(raw.KeepAlive, &asBool) == nil {
		keepAlive = asBool
	} else if json.Unmarshal(raw.KeepAlive, &asDict) == nil {
		keepAlive = len(asDict) > 0
	}
	return daemonPlist{Label: raw.Label, Path: plistPath, Disabled: raw.Disabled, KeepAlive: keepAlive, RunAtLoad: raw.RunAtLoad}, nil
}

// launchdStartNeedsKickstart reports whether Start must kickstart a job it
// has just bootstrapped. bootstrap already runs a RunAtLoad job; kickstarting
// one that finished quickly would run it a second time.
func launchdStartNeedsKickstart(p daemonPlist) bool {
	return !p.RunAtLoad
}

// launchdUnloadedDaemons returns the daemons whose plist is installed in
// /Library/LaunchDaemons but which `launchctl list` did not show (never
// bootstrapped, or booted out by Stop), as Stopped so they can be started.
// plists maps label → plist; overrides is `launchctl print-disabled system`
// (label → disabled), which wins over the plist's own Disabled key. A
// disabled daemon does not load at boot and launchd refuses to bootstrap it.
// Path stays empty: the plist is the job's configuration, not its executable.
func launchdUnloadedDaemons(listed []ServiceInfo, plists map[string]daemonPlist, overrides map[string]bool) []ServiceInfo {
	seen := make(map[string]bool, len(listed))
	for _, svc := range listed {
		seen[svc.Name] = true
	}
	labels := make([]string, 0, len(plists))
	for label := range plists {
		if !seen[label] {
			labels = append(labels, label)
		}
	}
	sort.Strings(labels)
	out := make([]ServiceInfo, 0, len(labels))
	for _, label := range labels {
		disabled := plists[label].Disabled
		if override, ok := overrides[label]; ok {
			disabled = override
		}
		startup := "Automatic"
		if disabled {
			startup = "Disabled"
		}
		out = append(out, ServiceInfo{
			Name:        label,
			DisplayName: label,
			Status:      "Stopped",
			StartupType: startup,
		})
	}
	return out
}

// parseLaunchctlPrintDisabled reads `launchctl print-disabled system`
// (`"label" => disabled|enabled|true|false`) into label → disabled, for
// every label that has an override.
func parseLaunchctlPrintDisabled(output string) map[string]bool {
	overrides := make(map[string]bool)
	for _, line := range strings.Split(output, "\n") {
		label, state, ok := strings.Cut(strings.TrimSpace(line), " => ")
		if !ok {
			continue
		}
		label = strings.Trim(label, `"`)
		switch state {
		case "disabled", "true":
			overrides[label] = true
		case "enabled", "false":
			overrides[label] = false
		}
	}
	return overrides
}

// maxServiceCommandOutput bounds the tool output carried in an error.
const maxServiceCommandOutput = 400

// serviceCmdError keeps the exit error reachable (errors.Is/As) while its
// text is the tool's own explanation.
type serviceCmdError struct {
	msg string
	err error
}

func (e *serviceCmdError) Error() string { return e.msg }
func (e *serviceCmdError) Unwrap() error { return e.err }

// serviceCommandError reports a failed service-control command with the
// tool's own explanation: systemctl and launchctl print why on stderr, and
// the exit status alone ("exit status 1") tells the technician nothing.
func serviceCommandError(action string, err error, output []byte) error {
	detail := strings.Join(strings.Fields(string(output)), " ")
	if detail == "" {
		return fmt.Errorf("failed to %s service: %w", action, err)
	}
	if truncated, cut := truncateStringBytes(detail, maxServiceCommandOutput); cut {
		detail = truncated + "…"
	}
	return &serviceCmdError{msg: fmt.Sprintf("failed to %s service: %s", action, detail), err: err}
}
