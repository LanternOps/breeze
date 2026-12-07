package tools

import (
	"path"
	"sort"
	"strings"
)

// Tag-free so every platform's CI runs the systemd table tests;
// services_linux.go only runs systemctl and hands the output here.

// systemdUnitRow is one line of `systemctl list-units --plain --no-legend`.
type systemdUnitRow struct {
	Unit   string
	Load   string
	Active string
	Sub    string
}

// parseSystemctlListUnits reads `systemctl list-units --type=service --all
// --no-pager --plain --no-legend` output: UNIT LOAD ACTIVE SUB DESCRIPTION.
func parseSystemctlListUnits(output string) ([]systemdUnitRow, error) {
	var rows []systemdUnitRow
	scanner := newBoundedScanner(output)
	for scanner.Scan() {
		// The header ("UNIT LOAD ...") and the legend lines are not .service
		// units, so the suffix check drops them; a unit may start with "UNIT".
		fields := strings.Fields(scanner.Text())
		// --plain drops the "●" before a failed unit; tolerate it anyway.
		if len(fields) > 0 && (fields[0] == "●" || fields[0] == "*") {
			fields = fields[1:]
		}
		if len(fields) < 4 || !strings.HasSuffix(fields[0], ".service") {
			continue
		}
		rows = append(rows, systemdUnitRow{Unit: fields[0], Load: fields[1], Active: fields[2], Sub: fields[3]})
	}
	return rows, scanner.Err()
}

// parseSystemctlListUnitFiles reads `systemctl list-unit-files --type=service
// --no-pager --no-legend` output (UNIT FILE, STATE, PRESET) into unit → state.
func parseSystemctlListUnitFiles(output string) (map[string]string, error) {
	states := make(map[string]string)
	scanner := newBoundedScanner(output)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || !strings.HasSuffix(fields[0], ".service") {
			continue
		}
		states[fields[0]] = fields[1]
	}
	return states, scanner.Err()
}

// systemdListStatus maps a list-units row to the status the UI shows. It
// reads ACTIVE, not SUB: a one-shot unit with RemainAfterExit=yes is
// "active (exited)", which systemd treats as started (Stop runs its ExecStop,
// Start is a no-op), so it is Running, not Stopped.
func systemdListStatus(row systemdUnitRow) string {
	switch row.Active {
	case "active", "reloading", "refreshing":
		return "Running"
	case "inactive":
		return "Stopped"
	case "failed":
		return "Failed"
	case "activating":
		return "Starting"
	case "deactivating":
		return "Stopping"
	default:
		return "Unknown"
	}
}

// systemdStartupType maps a unit-file state (`systemctl is-enabled`, or the
// STATE column of list-unit-files) to the reported startup type. A masked
// unit is reported apart from a disabled one: systemd refuses to start a
// masked unit at all, while a disabled one only does not start at boot.
func systemdStartupType(state string) string {
	switch strings.TrimSpace(state) {
	case "enabled", "enabled-runtime":
		return "Automatic"
	case "disabled":
		return "Disabled"
	case "masked", "masked-runtime":
		return "Masked"
	default:
		return "Manual"
	}
}

// buildSystemdServices turns list-units rows and the unit-file states into
// the service list. list-units shows only units systemd has loaded, and
// systemd unloads a stopped unit nothing references, so a disabled service
// drops out of it the moment it is stopped; installed unit files that are
// not loaded are listed as Stopped so they can be started again. Templates
// (foo@.service) and aliases are not services of their own. startupFor is
// the per-unit fallback for loaded units without a unit-file row of their
// own (instances of a template).
func buildSystemdServices(rows []systemdUnitRow, unitFiles map[string]string, ids map[string]string, startupFor func(unit string) string) []ServiceInfo {
	services := make([]ServiceInfo, 0, len(rows)+len(unitFiles))
	for _, row := range rows {
		// Referenced but with no unit file: it cannot be started. A running
		// one (its file deleted) can still be stopped, so it stays.
		if row.Load == "not-found" && row.Active == "inactive" {
			continue
		}
		// Targets reference some power/boot-state units, so they are often
		// loaded; they are refused here, so they are not offered either.
		if isSystemStateService(row.Unit) {
			continue
		}
		var startup string
		if row.Load == "masked" {
			startup = "Masked"
		} else if state, ok := unitFiles[row.Unit]; ok {
			startup = systemdStartupType(state)
		} else {
			startup = startupFor(row.Unit)
		}
		name := listedServiceName(row.Unit)
		services = append(services, ServiceInfo{
			Name:        name,
			DisplayName: name,
			Status:      systemdListStatus(row),
			StartupType: startup,
		})
	}

	for _, unit := range unloadedSystemdUnits(rows, unitFiles) {
		// An alias of another unit (older systemd lists it with its target's
		// state, not "alias") is that unit, listed already or on its own row.
		if id, ok := ids[unit]; ok && id != unit {
			continue
		}
		name := listedServiceName(unit)
		services = append(services, ServiceInfo{
			Name:        name,
			DisplayName: name,
			Status:      "Stopped",
			StartupType: systemdStartupType(unitFiles[unit]),
		})
	}
	return services
}

// unloadedSystemdUnits returns, sorted, the installed service unit files that
// list-units did not show. Templates and units listed as aliases are left out.
func unloadedSystemdUnits(rows []systemdUnitRow, unitFiles map[string]string) []string {
	loaded := make(map[string]bool, len(rows))
	for _, row := range rows {
		loaded[row.Unit] = true
	}
	unloaded := make([]string, 0, len(unitFiles))
	for unit, state := range unitFiles {
		if loaded[unit] || state == "alias" || strings.HasSuffix(unit, "@.service") || isSystemStateService(unit) {
			continue
		}
		unloaded = append(unloaded, unit)
	}
	sort.Strings(unloaded)
	return unloaded
}

// systemStateServices change the device's power or boot state when started:
// they reboot, power off, suspend, or drop to a rescue or debug shell. They
// are .service units, so the unit-type guard does not catch them, and they
// are installed (static) on every systemd host.
var systemStateServices = map[string]bool{
	"systemd-reboot.service":                 true,
	"systemd-poweroff.service":               true,
	"systemd-halt.service":                   true,
	"systemd-kexec.service":                  true,
	"systemd-soft-reboot.service":            true,
	"systemd-suspend.service":                true,
	"systemd-hibernate.service":              true,
	"systemd-hybrid-sleep.service":           true,
	"systemd-suspend-then-hibernate.service": true,
	"rescue.service":                         true,
	"emergency.service":                      true,
	"debug-shell.service":                    true,
}

// isSystemStateService reports whether name (with or without .service) is one
// of systemStateServices; they are neither listed nor controlled here.
func isSystemStateService(name string) bool {
	return systemStateServices[systemdUnitName(name)]
}

// resolveSystemdIDs reads `systemctl show --property=Id -- <units...>` and
// maps each requested unit to the unit it resolves to.
// systemd prints one Id= line per unit, in request order. Output that does
// not line up with the request returns nil (resolution unknown).
func resolveSystemdIDs(units []string, output string) map[string]string {
	var resolved []string
	for line := range strings.SplitSeq(output, "\n") {
		if id, ok := strings.CutPrefix(strings.TrimSpace(line), "Id="); ok {
			resolved = append(resolved, id)
		}
	}
	if len(resolved) != len(units) {
		return nil
	}
	ids := make(map[string]string, len(units))
	for i, unit := range units {
		ids[unit] = resolved[i]
	}
	return ids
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
