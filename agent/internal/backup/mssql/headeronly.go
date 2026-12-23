package mssql

import (
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"time"
)

// This file reads the log positions of a finished backup from RESTORE
// HEADERONLY. It carries no build tag so it has real unit test coverage on
// every platform, same rationale as sqlcmd.go.
//
// Columns are found by the names in the heading line, never by position: SQL
// Server has added columns over the years.

// lsnPattern is the only accepted form of a log sequence number: numeric(25,0)
// printed in full. It is kept as text, since it does not fit an int64 or a
// float64. A rounded, grouped or signed number does not match.
var lsnPattern = regexp.MustCompile(`^[0-9]{1,25}$`)

// headerDateLayout is how sqlcmd prints a datetime (Parse also accepts the
// fraction that follows the seconds).
const headerDateLayout = "2006-01-02 15:04:05"

// readBackupHeader fills in the log positions of backupFile. A header that
// cannot be read, in whole or in part, leaves the fields empty and is logged:
// the backup itself has already succeeded.
func readBackupHeader(serverName, backupFile string, result *BackupResult) {
	query, err := buildHeaderOnlyQuery(backupFile)
	var out string
	if err == nil {
		out, err = runSqlcmdWithHeadings(serverName, query)
	}
	if err != nil {
		slog.Warn("mssql: failed to retrieve LSN info", "error", err.Error())
		return
	}
	if err := parseHeaderOnly(out, result); err != nil {
		if containsSqlError(out) {
			err = errors.New(extractSqlError(out))
		}
		slog.Warn("mssql: no LSN info in the backup header", "error", err.Error())
	}
}

// parseHeaderOnly reads the one backup set described by output, which must
// start with the heading line sqlcmd prints when -h is not given.
func parseHeaderOnly(output string, result *BackupResult) error {
	names, rows := splitHeadings(output)
	if names == nil {
		return errors.New("output has no column names")
	}

	// A name or description can hold a line break, so a row may cover several
	// lines: it is complete once it has as many fields as there are names.
	var row []string
	for i, line := range rows {
		if row != nil {
			line = strings.Join(row, "|") + " " + line
		}
		row = strings.Split(line, "|")
		if len(row) < len(names) {
			continue
		}
		for _, rest := range rows[i+1:] {
			if strings.Count(rest, "|") >= len(names)-1 {
				return errors.New("output describes more than one backup set")
			}
		}
		break
	}
	if len(row) < len(names) {
		return errors.New("output has no complete row")
	}

	// A name or description can hold the separator too. Those columns come
	// before the positions, so the surplus fields shift the rest to the right.
	shift := len(row) - len(names)
	value := func(name string) string {
		for i, n := range names {
			if strings.EqualFold(n, name) {
				return strings.TrimSpace(row[i+shift])
			}
		}
		return ""
	}
	positions := []struct {
		name string
		dest *string
	}{
		{"FirstLSN", &result.FirstLSN},
		{"LastLSN", &result.LastLSN},
		{"CheckpointLSN", &result.CheckpointLSN},
		{"DatabaseBackupLSN", &result.DatabaseLSN},
	}

	// A shifted row is only trusted when everything around the positions has
	// the expected form. One surplus separator further right would otherwise
	// pass a neighboring value off as another.
	if shift > 0 {
		_, startErr := time.Parse(headerDateLayout, value("BackupStartDate"))
		_, finishErr := time.Parse(headerDateLayout, value("BackupFinishDate"))
		ok := startErr == nil && finishErr == nil
		for _, p := range positions {
			ok = ok && lsnPattern.MatchString(value(p.name))
		}
		if !ok {
			return errors.New("row has more fields than there are column names")
		}
	}

	for _, p := range positions {
		if v := value(p.name); lsnPattern.MatchString(v) {
			*p.dest = v
		} else {
			slog.Warn("mssql: backup header value is not a log sequence number; leaving it out", "column", p.name)
		}
	}
	if finished, ok := parseHeaderDate(value("BackupFinishDate"), time.Local); ok {
		result.FinishedAt = finished
	} else {
		slog.Warn("mssql: backup header has no unambiguous finish date; leaving it out")
	}
	result.CopyOnly = value("IsCopyOnly") == "1"
	return nil
}

// parseHeaderDate reads a datetime printed as local time without an offset. SQL
// Server runs on the same machine as this helper, so loc is time.Local.
func parseHeaderDate(value string, loc *time.Location) (time.Time, bool) {
	t, err := time.ParseInLocation(headerDateLayout, value, loc)
	if err != nil {
		return time.Time{}, false
	}
	// Where the clocks change a local time can occur twice, or never. Read
	// with each offset in use around it, exactly one may give this time back.
	wall, _ := time.Parse(headerDateLayout, value)
	matches := 0
	_, before := t.Add(-24 * time.Hour).Zone()
	_, after := t.Add(24 * time.Hour).Zone()
	offsets := []int{before}
	if after != before {
		offsets = append(offsets, after)
	}
	for _, offset := range offsets {
		candidate := wall.Add(-time.Duration(offset) * time.Second).In(loc)
		if _, actual := candidate.Zone(); actual == offset {
			t = candidate
			matches++
		}
	}
	return t, matches == 1
}

// splitHeadings returns the column names and the lines below them, without
// the rule sqlcmd draws under the names. names is nil when there are none.
func splitHeadings(output string) (names, rows []string) {
	lines := strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n")
	for i, line := range lines {
		upper := "|" + strings.ToUpper(strings.ReplaceAll(line, " ", "")) + "|"
		if !strings.Contains(upper, "|FIRSTLSN|") || !strings.Contains(upper, "|LASTLSN|") {
			continue
		}
		for _, name := range strings.Split(line, "|") {
			names = append(names, strings.TrimSpace(name))
		}
		rows = lines[i+1:]
		if len(rows) > 0 && strings.Trim(rows[0], "-| ") == "" {
			rows = rows[1:]
		}
		return names, rows
	}
	return nil, nil
}
