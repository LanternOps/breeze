package patching

import (
	"fmt"
	"strings"
)

// PackageState is what one winget read says about one package (#14130).
type PackageState string

const (
	// PackagePresent: winget exited 0 with exactly one row whose Id equals the
	// query. It reports the app winget associates with the id, which is the
	// same association the install path acts on.
	PackagePresent PackageState = "present"
	// PackageAbsent: winget exited with its "no installed package found"
	// code. Nothing else is a negative.
	PackageAbsent PackageState = "absent"
	// PackageUnknown: the read failed or could not be parsed. Never treated
	// as absent.
	PackageUnknown PackageState = "unknown"
)

// PackageRead is one read of one package.
type PackageRead struct {
	State            PackageState `json:"state"`
	Name             string       `json:"name,omitempty"`             // winget's Name cell
	InstalledVersion string       `json:"installedVersion,omitempty"` // "" when unread
	AvailableVersion string       `json:"availableVersion,omitempty"` // "" when winget offers no upgrade
	WingetCode       string       `json:"wingetCode,omitempty"`       // "0x%08X" of the read; "" when winget did not run
}

// wingetExitNoApplicationsFound is APPINSTALLER_CLI_ERROR_NO_APPLICATIONS_FOUND.
// Taken from the O1 lab capture (not-installed.A.exit.txt, unknown-id.A): `list
// --exact --id` exits with it both for a valid id that is not installed and
// for an id the source does not know. It is the ONLY code read as absent.
const wingetExitNoApplicationsFound uint32 = 0x8A150014

// systemReadPackageArgs is the read the O1 capture ran. No --scope: the lab saw
// byte-identical output with and without `--scope machine`, and the unscoped
// form is the one that also sees installs the machine filter misses (the same
// reason systemUnscopedUpgradeArgs exists).
func systemReadPackageArgs(id string) []string {
	return []string{"list", "--exact", "--id", id, "--source", "winget",
		"--accept-source-agreements", "--disable-interactivity"}
}

// formatWingetCode renders a winget exit code as an unsigned DWORD. The code
// can surface signed or unsigned depending on how it was narrowed.
func formatWingetCode(code int) string {
	return fmt.Sprintf("0x%08X", uint32(code))
}

// ReadPackage reads one package's installed state. It never runs anything for
// an invalid id, and every failure other than winget's own "no installed
// package found" exit is PackageUnknown. IsInstalled is deliberately not used:
// it reads every non-zero exit as absent and matches by substring.
func (p *SystemWingetProvider) ReadPackage(id string) PackageRead {
	if !validWingetPkgID.MatchString(id) {
		return PackageRead{State: PackageUnknown}
	}
	stdout, _, code, err := p.run(p.wingetPath, systemReadPackageArgs(id), systemWingetScanTimeout)
	if err != nil {
		log.Warn("winget package read could not run; state unknown", "package", id, "error", err.Error())
		return PackageRead{State: PackageUnknown}
	}
	read := PackageRead{State: PackageUnknown, WingetCode: formatWingetCode(code)}
	if uint32(code) == wingetExitNoApplicationsFound {
		read.State = PackageAbsent
		return read
	}
	if code != 0 {
		return read
	}
	name, installed, available, ok := parseSinglePackageRow(stdout, id)
	if !ok {
		return read
	}
	read.State = PackagePresent
	read.Name = name
	read.InstalledVersion = installed
	read.AvailableVersion = available
	return read
}

// parseSinglePackageRow reads the one-row table `winget list --exact --id`
// prints. ok is false unless there is an English header (Name, Id, Version,
// and optionally Available) directly above a dash separator, exactly one
// non-blank row after it, and that row's Id cell equals id case-insensitively.
//
// Lines before the header are skipped: winget can print a warning such as
// "Failed in attempting to update the source: winget" first. Header offsets
// are byte offsets of ASCII text; a non-ASCII character in the Name cell
// shifts the row's bytes right, so the Id is located in the row itself and
// the Version and Available offsets are shifted by the same amount. Id and
// version cells are ASCII.
func parseSinglePackageRow(output, id string) (name, installed, available string, ok bool) {
	lines := strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n")
	sep := -1
	for i, line := range lines {
		if isSeparatorLine(line) {
			sep = i
			break
		}
	}
	if sep < 1 {
		return "", "", "", false
	}
	header := strings.TrimRight(lines[sep-1], " \r")
	cols := findColumnBoundaries(header, []string{"Name", "Id", "Version"})
	if cols == nil || cols.name != 0 {
		return "", "", "", false
	}
	var rows []string
	for _, line := range lines[sep+1:] {
		line = strings.TrimRight(line, " \r")
		if strings.TrimSpace(line) != "" {
			rows = append(rows, line)
		}
	}
	if len(rows) != 1 {
		return "", "", "", false
	}
	return extractPackageRow(rows[0], cols, id)
}

// extractPackageRow finds id as the row's Id cell and reads the cells around
// it. The match must be a whole space-delimited token at or after the header's
// Id offset, followed only by spaces up to the (shifted) Version offset, so a
// Name that happens to contain the id, or an Id cell that is longer, truncated
// or different, is not a match.
func extractPackageRow(row string, cols *columnPositions, id string) (name, installed, available string, ok bool) {
	// The Id column is padded to its widest cell plus at least one space, so
	// an id as wide as the column cannot be this row's Id cell.
	if cols.id < 1 || len(id) >= cols.version-cols.id {
		return "", "", "", false
	}
	for at := cols.id; at+len(id) <= len(row); at++ {
		if row[at-1] != ' ' || !strings.EqualFold(row[at:at+len(id)], id) {
			continue
		}
		delta := at - cols.id
		versionAt := cols.version + delta
		end := at + len(id)
		if versionAt > len(row) || end > versionAt || strings.TrimSpace(row[end:versionAt]) != "" {
			continue
		}
		name = strings.TrimSpace(row[:at])
		if cols.available > 0 {
			availableAt := cols.available + delta
			installed = safeSubstring(row, versionAt, availableAt)
			available = safeSubstring(row, availableAt, len(row))
		} else {
			installed = safeSubstring(row, versionAt, len(row))
		}
		if name == "" || installed == "" {
			return "", "", "", false
		}
		return name, installed, available, true
	}
	return "", "", "", false
}
