//go:build linux

package tools

import (
	"fmt"
	"path"
	"strings"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

func listServicesOS(search, statusFilter string) ([]ServiceInfo, error) {
	// Use systemctl to list all services
	cmd := procspawn.Command("systemctl", "list-units", "--type=service", "--all", "--no-pager", "--plain")
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("failed to list services: %w", err)
	}

	var services []ServiceInfo
	searchLower := strings.ToLower(search)
	scanner := newBoundedScanner(string(output))

	for scanner.Scan() {
		line := scanner.Text()
		if line == "" || strings.HasPrefix(line, "UNIT") {
			continue
		}

		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}

		name := listedServiceName(fields[0])
		status := "Unknown"
		if len(fields) > 3 {
			switch fields[3] {
			case "running":
				status = "Running"
			case "exited", "dead":
				status = "Stopped"
			case "failed":
				status = "Failed"
			default:
				status = fields[3]
			}
		}

		info := ServiceInfo{
			Name:        name,
			DisplayName: name,
			Status:      status,
			StartupType: getServiceStartType(name),
		}

		// Apply search filter
		if search != "" && !strings.Contains(strings.ToLower(info.Name), searchLower) {
			continue
		}

		// Apply status filter
		if statusFilter != "" && !strings.EqualFold(info.Status, statusFilter) {
			continue
		}

		services = append(services, info)
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("failed to parse systemctl list output: %w", err)
	}

	return services, nil
}

func getServiceOS(name string) (*ServiceInfo, error) {
	// Get service status
	cmd := procspawn.Command("systemctl", "show",
		"--property=LoadState,ActiveState,SubState,Description,ExecStart", "--", systemdUnitName(name))
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("service not found: %w", err)
	}

	props, err := parseSystemctlProperties(string(output))
	if err != nil {
		return nil, err
	}

	status := "Unknown"
	switch props["ActiveState"] {
	case "active":
		status = "Running"
	case "inactive", "dead":
		status = "Stopped"
	case "failed":
		status = "Failed"
	default:
		status = props["ActiveState"]
	}

	return &ServiceInfo{
		Name:        name,
		DisplayName: name,
		Status:      status,
		StartupType: getServiceStartType(name),
		Description: props["Description"],
		Path:        props["ExecStart"],
	}, nil
}

func startServiceOS(name string) error {
	if err := refuseSystemStateUnit(name); err != nil {
		return err
	}
	cmd := procspawn.Command("systemctl", "start", "--", systemdUnitName(name))
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("failed to start service: %w", err)
	}
	return nil
}

func stopServiceOS(name string) error {
	if err := refuseSystemStateUnit(name); err != nil {
		return err
	}
	cmd := procspawn.Command("systemctl", "stop", "--", systemdUnitName(name))
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("failed to stop service: %w", err)
	}
	return nil
}

func restartServiceOS(name string) error {
	if err := refuseSystemStateUnit(name); err != nil {
		return err
	}
	cmd := procspawn.Command("systemctl", "restart", "--", systemdUnitName(name))
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("failed to restart service: %w", err)
	}
	return nil
}

// These units control system state, which gets past the isAgentService guard:
// stopping sysinit.target or system.slice stops the agent through its
// dependencies, and starting reboot.target reboots the device. systemctl expands
// glob patterns to every matching loaded unit, so `*.service` would reach the
// agent too; unit names never contain these characters.
func refuseSystemStateUnit(name string) error {
	if strings.ContainsAny(name, "*?[") {
		return fmt.Errorf("service name must not contain wildcard characters")
	}
	switch ext := path.Ext(name); ext {
	case ".target", ".slice", ".scope", ".mount", ".automount", ".swap", ".device":
		return fmt.Errorf("%s units cannot be started, stopped or restarted here", ext[1:])
	}
	return nil
}

func systemdUnitName(name string) string {
	switch path.Ext(name) {
	case ".service", ".socket", ".timer", ".mount", ".target", ".path",
		".slice", ".scope", ".device", ".swap", ".automount":
		return name
	}
	return name + ".service"
}

// A listed name must map back to the same unit, or actions on it hit another
// one: trimmed, snap.foo.timer.service would become the timer unit.
func listedServiceName(unit string) string {
	if name := strings.TrimSuffix(unit, ".service"); systemdUnitName(name) == unit {
		return name
	}
	return unit
}

func getServiceStartType(name string) string {
	cmd := procspawn.Command("systemctl", "is-enabled", "--", systemdUnitName(name))
	output, _ := cmd.Output()
	result := strings.TrimSpace(string(output))

	switch result {
	case "enabled":
		return "Automatic"
	case "disabled":
		return "Disabled"
	case "masked":
		return "Disabled"
	default:
		return "Manual"
	}
}

func parseSystemctlProperties(output string) (map[string]string, error) {
	props := make(map[string]string)
	scanner := newBoundedScanner(output)
	for scanner.Scan() {
		line := scanner.Text()
		parts := strings.SplitN(line, "=", 2)
		if len(parts) == 2 {
			props[parts[0]] = parts[1]
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("failed to parse systemctl properties: %w", err)
	}
	return props, nil
}
