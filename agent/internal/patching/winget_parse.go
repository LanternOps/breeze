package patching

import (
	"bufio"
	"errors"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/width"
)

// validWingetPkgID matches the winget package identifiers the agent accepts
// (e.g. "Mozilla.Firefox", "Notepad++.Notepad++"): a letter or digit, then up
// to 255 letters, digits, ".", "_", "+" or "-".
//
// winget's own manifest rule is a deny-list that also allows characters such
// as "&", ";", "'", "(" and "%". The agent deliberately accepts only "+" beyond
// the original set (#14566): the id always reaches winget as a single argv
// element, never through a shell, but a narrow allow-list keeps it that way
// for every future caller. The leading letter or digit keeps winget from
// reading an id as a flag.
//
// Callers outside this package (remote/tools validateSoftwarePackageID, the
// heartbeat verify_packages and repair_package handlers) go through
// IsValidWingetPackageID. Mirrors, kept in step: the API's WINGET_PACKAGE_ID_RE
// (apps/api/src/services/softwareInstallMethodSchemas.ts), the web's
// WINGET_PACKAGE_ID_RE (apps/web/src/lib/packageIdValidation.ts), and the
// shared PROVIDER_PACKAGE_ID_PATTERN (packages/shared/src/validators/
// patchOutcome.ts), which has the same characters but caps an id at 128 for
// the outcome tables. The API's release-test runner (aiPatchTestRunner.ts) is
// narrower on purpose.
var validWingetPkgID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._+\-]{0,255}$`)

// IsValidWingetPackageID reports whether id is a winget package identifier the
// agent will pass to winget.
func IsValidWingetPackageID(id string) bool {
	return validWingetPkgID.MatchString(id)
}

// errWingetNoTable reports that winget's output contained neither a parsable
// result table nor a recognized "matched nothing" message, so the run cannot be
// distinguished from a failure. Callers MUST treat it as a skipped scan and
// never as an empty result: an empty result is tombstoning input, and sweeping
// a device's pending third-party patches on the strength of output we could not
// even parse wipes rows nothing ever inspected (#2726).
var errWingetNoTable = errors.New("winget output has no parsable table header")

// errWingetNoReadableRow reports a table with rows of which none could be read.
// Callers treat it like errWingetNoTable (#15563).
var errWingetNoReadableRow = errors.New("winget output has a table, but no row could be read")

// errWingetSourceFailed reports a list for which winget got no answer from its
// source. For a plain `winget upgrade` that is only a warning: winget leaves out
// the results of the source and ends with "No installed package found", as on a
// machine with nothing to upgrade. Callers treat it like errWingetNoTable.
var errWingetSourceFailed = errors.New("winget could not search its source")

// wingetSourceFailedMessage is the start of that warning. A failed refresh of a
// source has another one ("Failed in attempting to update the source"), after
// which winget goes on with the index it has.
const wingetSourceFailedMessage = "failed when searching source"

// wingetNoResultsMessages are the messages winget prints INSTEAD of a result
// table when it ran correctly but matched nothing. This matters because
// `winget upgrade` on a fully up-to-date machine emits no header at all — just
// "No installed package found matching input criteria." — so recognizing these
// is what keeps a genuinely-empty scan from being misreported as a skip (which
// would leave installed patches stuck as "pending" forever).
//
// Necessarily English-only: winget localizes both these strings and its column
// headers, so on a localized Windows the headerless output falls through to
// errWingetNoTable and the scan is reported as skipped. That is the safe
// direction — stale pending rows survive rather than being tombstoned by a scan
// that saw nothing.
var wingetNoResultsMessages = []string{
	"no installed package found",
	"no package found matching input criteria",
	"no applicable update found",
	"no applicable upgrade found",
	"no available upgrade found",
	"no newer package versions are available",
	"no upgrade available",
	"no upgrades available",
}

// wingetReportsNoResults reports whether output carries an explicit winget
// "matched nothing" message.
func wingetReportsNoResults(output string) bool {
	lower := strings.ToLower(output)
	for _, msg := range wingetNoResultsMessages {
		if strings.Contains(lower, msg) {
			return true
		}
	}
	return false
}

// parseWingetUpgradeOutput parses `winget upgrade` table output into available patches.
// winget upgrade output format:
//
//	Name            Id                  Version   Available  Source
//	---------------------------------------------------------------
//	Mozilla Firefox Mozilla.Firefox     128.0     129.0      winget
//
// Returns errWingetNoTable when there is no header AND no recognized
// "matched nothing" message — see that error's doc comment for why the caller
// must not collapse that case into an empty slice. errWingetSourceFailed is the
// same for a "matched nothing" that comes from a source without an answer.
func parseWingetUpgradeOutput(output string) ([]AvailablePatch, error) {
	output = visibleWingetLines(output)
	cols := findColumnBoundaries(output, []string{"Name", "Id", "Version", "Available"})
	if cols == nil {
		if strings.Contains(strings.ToLower(output), wingetSourceFailedMessage) {
			return nil, errWingetSourceFailed
		}
		if wingetReportsNoResults(output) {
			return nil, nil
		}
		return nil, errWingetNoTable
	}

	var patches []AvailablePatch
	var unreadable []string
	scanner := bufio.NewScanner(strings.NewReader(output))
	pastSeparator := false

	for scanner.Scan() {
		line := scanner.Text()

		// Skip until we pass the separator line
		if !pastSeparator {
			if isSeparatorLine(line) {
				pastSeparator = true
			}
			continue
		}

		// Skip empty lines and footer lines
		if strings.TrimSpace(line) == "" {
			continue
		}
		// winget prints a summary line like "X upgrades available."
		if strings.Contains(line, " upgrades available") || strings.Contains(line, " upgrade available") {
			continue
		}
		// winget prints informational messages when no results found
		if strings.Contains(line, "No installed package") || strings.Contains(line, "No applicable update") {
			continue
		}

		name, id, version, available := extractUpgradeColumns(line, cols)
		if id == "" || !validWingetPkgID.MatchString(id) {
			if id == "" {
				id = strings.TrimSpace(line)
			}
			unreadable = append(unreadable, id)
			continue
		}

		patches = append(patches, AvailablePatch{
			ID:          id,
			Title:       strings.TrimSpace(name),
			Version:     strings.TrimSpace(available),
			Description: "current: " + strings.TrimSpace(version),
			Category:    "application",
			Severity:    "unknown",
			UpdateType:  "software",
		})
	}

	if len(unreadable) > 0 {
		if len(patches) == 0 {
			return nil, errWingetNoReadableRow
		}
		log.Warn("winget upgrade list has rows that could not be read; these updates are missing",
			"rejectedCount", len(unreadable),
			"rejectedIds", rejectedWingetIDsForLog(unreadable))
	}
	return patches, nil
}

// parseWingetListOutput parses `winget list` table output into installed patches.
// winget list output format:
//
//	Name            Id                  Version   Source
//	----------------------------------------------------
//	Mozilla Firefox Mozilla.Firefox     128.0     winget
func parseWingetListOutput(output string) []InstalledPatch {
	installed, _ := parseWingetListOutputCounted(output)
	return installed
}

// parseWingetListOutputCounted is parseWingetListOutput that also returns the
// non-blank table rows it dropped because no valid Id could be read from them
// (a cell winget cut short with "…", or a row that does not follow the columns). Those packages are still installed (#14480). Each
// entry is the row's Id cell, or the start of the row when that cell is empty,
// so the caller can log what was dropped (#14566).
func parseWingetListOutputCounted(output string) ([]InstalledPatch, []string) {
	output = visibleWingetLines(output)
	cols := findColumnBoundaries(output, []string{"Name", "Id", "Version"})
	if cols == nil {
		return nil, nil
	}
	var rejected []string

	var installed []InstalledPatch
	scanner := bufio.NewScanner(strings.NewReader(output))
	pastSeparator := false

	for scanner.Scan() {
		line := scanner.Text()

		if !pastSeparator {
			if isSeparatorLine(line) {
				pastSeparator = true
			}
			continue
		}

		if strings.TrimSpace(line) == "" {
			continue
		}

		name, id, version := extractListColumns(line, cols)
		if id == "" || !validWingetPkgID.MatchString(id) {
			if id == "" {
				id = strings.TrimSpace(line)
			}
			rejected = append(rejected, id)
			continue
		}

		installed = append(installed, InstalledPatch{
			ID:      id,
			Title:   strings.TrimSpace(name),
			Version: strings.TrimSpace(version),
		})
	}

	return installed, rejected
}

// visibleWingetLines keeps what a console would show of each line: winget draws
// its spinner and progress bar with carriage returns, and writes the table header
// on that same line. Left in, they shift every column by thousands of bytes.
func visibleWingetLines(output string) string {
	lines := strings.Split(output, "\n")
	for i, line := range lines {
		line = strings.TrimRight(line, "\r")
		lines[i] = line[strings.LastIndexByte(line, '\r')+1:]
	}
	return strings.Join(lines, "\n")
}

// columnPositions holds the start positions of known columns in winget table output.
type columnPositions struct {
	name      int
	id        int
	version   int
	available int // -1 if not present (list output)
}

// findColumnBoundaries finds column start positions from the header line.
func findColumnBoundaries(output string, requiredCols []string) *columnPositions {
	scanner := bufio.NewScanner(strings.NewReader(output))
	for scanner.Scan() {
		line := scanner.Text()

		nameIdx := strings.Index(line, "Name")
		idIdx := strings.Index(line, "Id")
		versionIdx := strings.Index(line, "Version")
		if nameIdx == -1 || idIdx == -1 || versionIdx == -1 {
			continue
		}
		// Verify Id comes after Name and Version comes after Id
		if idIdx <= nameIdx || versionIdx <= idIdx {
			continue
		}

		cols := &columnPositions{
			name:      nameIdx,
			id:        idIdx,
			version:   versionIdx,
			available: -1,
		}

		availIdx := strings.Index(line, "Available")
		if availIdx > versionIdx {
			cols.available = availIdx
		}

		return cols
	}
	return nil
}

// isSeparatorLine checks if a line is a winget table separator (all dashes/spaces).
func isSeparatorLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	if len(trimmed) < 10 {
		return false
	}
	for _, ch := range trimmed {
		if ch != '-' && ch != ' ' {
			return false
		}
	}
	return true
}

// extractUpgradeColumns extracts Name, Id, Version, Available from a data row.
func extractUpgradeColumns(line string, cols *columnPositions) (name, id, version, available string) {
	row := displayCells(line)
	if !rowFitsColumns(row, cols) {
		return
	}
	name = cell(row, cols.name, cols.id)
	if cols.available > 0 {
		id = cell(row, cols.id, cols.version)
		version = cell(row, cols.version, cols.available)
		available = cell(row, cols.available, len(row))
		// Available column may contain "Source" at the end — trim the source column
		if spaceIdx := strings.LastIndex(strings.TrimSpace(available), " "); spaceIdx > 0 {
			candidate := strings.TrimSpace(available[:spaceIdx])
			// Only strip if the trailing part looks like a source name (no dots/numbers)
			tail := strings.TrimSpace(available[spaceIdx:])
			if !strings.ContainsAny(tail, ".0123456789") {
				available = candidate
			}
		}
	} else {
		id = cell(row, cols.id, cols.version)
		version = cell(row, cols.version, len(row))
	}
	return
}

// extractListColumns extracts Name, Id, Version from a data row.
func extractListColumns(line string, cols *columnPositions) (name, id, version string) {
	row := displayCells(line)
	if !rowFitsColumns(row, cols) {
		return
	}
	name = cell(row, cols.name, cols.id)
	id = cell(row, cols.id, cols.version)
	// `winget list` grows an Available column once any package has an upgrade.
	// Without stopping there, the Version cell would run to end-of-line and
	// concatenate Version+Available ("2.51.0.2   2.55.0.3"). Stop at the
	// Available column when present, matching extractUpgradeColumns.
	if cols.available > 0 {
		version = cell(row, cols.version, cols.available)
		return
	}
	version = cell(row, cols.version, len(row))
	// Version column may have Source appended — trim if present
	if spaceIdx := strings.LastIndex(strings.TrimSpace(version), " "); spaceIdx > 0 {
		candidate := strings.TrimSpace(version[:spaceIdx])
		tail := strings.TrimSpace(version[spaceIdx:])
		if !strings.ContainsAny(tail, ".0123456789") {
			version = candidate
		}
	}
	return
}

// rowFitsColumns reports whether the Id cell of row starts and ends where the header
// says. Reading a shifted row anyway would cut the id short.
func rowFitsColumns(row []string, cols *columnPositions) bool {
	return len(row) > cols.id && row[cols.id-1] == " " &&
		(len(row) <= cols.version || row[cols.version-1] == " ")
}

// displayCells splits a line into the cells a console draws, because winget pads its
// columns by display width. A wide character (Chinese, Japanese, Korean, most emoji) takes
// two cells: its text is in the first one and the second is empty. A combining mark takes
// none and stays with the character before it.
func displayCells(line string) []string {
	cells := make([]string, 0, len(line))
	last := -1 // the cell of the previous character
	joined := false
	for _, r := range line {
		joiner := r == '\u200d'
		if last >= 0 && (joiner || joined || unicode.In(r, unicode.Mn, unicode.Me)) {
			cells[last] += string(r)
			joined = joiner
			continue
		}
		last = len(cells)
		cells = append(cells, string(r))
		if kind := width.LookupRune(r).Kind(); kind == width.EastAsianWide || kind == width.EastAsianFullwidth {
			cells = append(cells, "")
		}
	}
	return cells
}

// cell returns the trimmed text between two columns of displayCells.
func cell(row []string, start, end int) string {
	end = min(end, len(row))
	if start >= end {
		return ""
	}
	return strings.TrimSpace(strings.Join(row[start:end], ""))
}

// safeSubstring extracts a substring with bounds checking and trims whitespace.
func safeSubstring(s string, start, end int) string {
	if start < 0 {
		start = 0
	}
	if end > len(s) {
		end = len(s)
	}
	if start >= end {
		return ""
	}
	return strings.TrimSpace(s[start:end])
}

const (
	maxLoggedRejectedWingetIDs   = 10
	maxLoggedRejectedWingetIDLen = 128
)

// rejectedWingetIDsForLog caps the rejected Id cells for a log field: at most
// maxLoggedRejectedWingetIDs entries, each cut to maxLoggedRejectedWingetIDLen
// bytes on a rune boundary.
func rejectedWingetIDsForLog(rejected []string) []string {
	n := min(len(rejected), maxLoggedRejectedWingetIDs)
	out := make([]string, 0, n)
	for _, id := range rejected[:n] {
		if len(id) > maxLoggedRejectedWingetIDLen {
			cut := maxLoggedRejectedWingetIDLen
			for cut > 0 && !utf8.RuneStart(id[cut]) {
				cut--
			}
			id = id[:cut] + "…"
		}
		out = append(out, id)
	}
	return out
}
