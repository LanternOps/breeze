//go:build linux

package tools

import (
	"fmt"
	"path"
	"strings"

	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/wire"
)

func listServicesOS(search, statusFilter string) ([]ServiceInfo, error) {
	output, err := procspawn.Command("systemctl", "list-units", "--type=service", "--all", "--no-pager", "--plain", "--no-legend").Output()
	if err != nil {
		return nil, fmt.Errorf("failed to list services: %w", err)
	}
	rows, err := parseSystemctlListUnits(string(output))
	if err != nil {
		return nil, fmt.Errorf("failed to parse systemctl list output: %w", err)
	}

	// Installed unit files: their startup type in one call, and the units
	// systemd has not loaded. Without them the list still works (loaded
	// units, startup type per unit), so a failure here is logged, not fatal.
	var unitFiles map[string]string
	if filesOut, err := procspawn.Command("systemctl", "list-unit-files", "--type=service", "--no-pager", "--no-legend").Output(); err != nil {
		servicesLog.Warn("systemctl list-unit-files failed; listing loaded units only", "error", err.Error())
	} else if unitFiles, err = parseSystemctlListUnitFiles(string(filesOut)); err != nil {
		servicesLog.Warn("could not parse systemctl list-unit-files output; listing loaded units only", "error", err.Error())
		unitFiles = nil
	}

	all := buildSystemdServices(rows, unitFiles, systemdUnitIDs(unloadedSystemdUnits(rows, unitFiles)), func(unit string) string {
		return getServiceStartType(listedServiceName(unit))
	})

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

// systemdUnitIDs asks systemd which unit each name resolves to, so an alias
// whose unit-file state is not "alias" (systemd before v250) is not listed
// twice. Best effort: on failure every unit is taken as its own.
func systemdUnitIDs(units []string) map[string]string {
	if len(units) == 0 {
		return nil
	}
	args := append([]string{"show", "--property=Id", "--"}, units...)
	out, err := procspawn.Command("systemctl", args...).Output()
	if err != nil {
		servicesLog.Warn("systemctl show --property=Id failed; aliases of installed units may be listed", "error", err.Error())
		return nil
	}
	ids := resolveSystemdIDs(units, string(out))
	if ids == nil {
		servicesLog.Warn("systemctl show --property=Id output did not match the request; aliases of installed units may be listed", "units", len(units))
	}
	return ids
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
	// systemctl show succeeds for a unit that does not exist.
	if props["LoadState"] == "not-found" {
		return nil, fmt.Errorf("service not found: %s", systemdUnitName(name))
	}

	// Same mapping as the list, so a unit reads the same in both.
	status := systemdListStatus(systemdUnitRow{Active: props["ActiveState"], Sub: props["SubState"]})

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
	out, err := procspawn.Command("systemctl", "start", "--", systemdUnitName(name)).CombinedOutput()
	if err != nil {
		return serviceCommandError("start", err, out)
	}
	return nil
}

func stopServiceOS(name string) error {
	if err := refuseSystemStateUnit(name); err != nil {
		return err
	}
	out, err := procspawn.Command("systemctl", "stop", "--", systemdUnitName(name)).CombinedOutput()
	if err != nil {
		return serviceCommandError("stop", err, out)
	}
	return nil
}

func restartServiceOS(name string) error {
	if err := refuseSystemStateUnit(name); err != nil {
		return err
	}
	out, err := procspawn.Command("systemctl", "restart", "--", systemdUnitName(name)).CombinedOutput()
	if err != nil {
		return serviceCommandError("restart", err, out)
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
		return errorCodef(wire.ErrCodeInvalidArgument, "service name must not contain wildcard characters")
	}
	switch ext := path.Ext(name); ext {
	case ".target", ".slice", ".scope", ".mount", ".automount", ".swap", ".device":
		return errorCodef(wire.ErrCodeProtectedService, "%s units cannot be started, stopped or restarted here", ext[1:])
	}
	if isSystemStateService(name) {
		return errorCodef(wire.ErrCodeProtectedService, "%s changes the device's power or boot state and cannot be started, stopped or restarted here", systemdUnitName(name))
	}
	return nil
}

func getServiceStartType(name string) string {
	output, _ := procspawn.Command("systemctl", "is-enabled", "--", systemdUnitName(name)).Output()
	return systemdStartupType(string(output))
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
