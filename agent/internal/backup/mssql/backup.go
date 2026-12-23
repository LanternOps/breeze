//go:build windows

package mssql

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
)

// RunBackup executes a SQL Server backup via sqlcmd.
//
// Supported backupType values: "full", "differential", "log".
//
// outputPath is accepted for source compatibility with existing callers
// (it used to be the directory the Breeze helper's own process wrote the
// backup file into) but is no longer used to place the file: BACKUP
// DATABASE/LOG is executed by the SQL Server service, not the Breeze
// helper, so the file has to land somewhere that service's own account can
// open — which the helper's process-local staging directory generally is
// not (D23: the helper runs as SYSTEM, whose os.TempDir() resolves to
// C:\Windows\SystemTemp, closed to the SQL Server service account). See
// resolveBackupTargetDir, which RunBackup uses instead.
//
// Returns a BackupResult with file location and LSN chain info.
func RunBackup(instance, database, backupType, outputPath string) (*BackupResult, error) {
	return runBackup(instance, database, backupType)
}

// containsSqlError and extractSqlError (generic sqlcmd-output error
// detection, used by backup.go and restore.go) now live in sqlcmd.go, tag-
// neutral like the rest of the sqlcmd output-parsing helpers, since
// backuptarget.go needs them too to tell a real SERVERPROPERTY value apart
// from a T-SQL error message riding in on the same successful-exit output.

// ListBackups queries msdb for backup history of a given database.
func ListBackups(instance, database string, limit int) ([]BackupResult, error) {
	if instance == "" {
		return nil, fmt.Errorf("%w: instance name is required", ErrBackupFailed)
	}
	if err := validateInstanceName(instance); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBackupFailed, err)
	}

	serverName := buildServerName(instance)

	if limit <= 0 {
		limit = 20
	}

	binding, whereClause := "", ""
	if database != "" {
		bound, bindErr := bindNVarchar("@database_name", database)
		if bindErr != nil {
			return nil, fmt.Errorf("list backups: %w", bindErr)
		}
		binding, whereClause = bound+" ", "WHERE bs.database_name = @database_name"
	}

	query := binding + fmt.Sprintf(singleLine(`SELECT TOP %d
		bs.database_name,
		CASE bs.type WHEN 'D' THEN 'full' WHEN 'I' THEN 'differential' WHEN 'L' THEN 'log' ELSE 'other' END,
		bmf.physical_device_name,
		CAST(bs.backup_size AS BIGINT),
		bs.compressed_backup_size,
		CAST(bs.first_lsn AS VARCHAR(50)),
		CAST(bs.last_lsn AS VARCHAR(50)),
		CAST(bs.database_backup_lsn AS VARCHAR(50)),
		DATEDIFF(ms, bs.backup_start_date, bs.backup_finish_date)
	FROM msdb.dbo.backupset bs
	JOIN msdb.dbo.backupmediafamily bmf ON bs.media_set_id = bmf.media_set_id
	%s
	ORDER BY bs.backup_start_date DESC`),
		limit, whereClause,
	)

	out, err := runSqlcmd(serverName, query)
	if err != nil {
		return nil, fmt.Errorf("list backups: %w", err)
	}

	var results []BackupResult
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "-") || strings.HasPrefix(line, "(") {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 9 {
			continue
		}

		sizeBytes, parseErr := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
		if parseErr != nil {
			slog.Warn("mssql: failed to parse backup size", "value", strings.TrimSpace(parts[3]), "error", parseErr.Error())
		}
		compressedSize, parseErr := strconv.ParseInt(strings.TrimSpace(parts[4]), 10, 64)
		if parseErr != nil {
			slog.Warn("mssql: failed to parse compressed size", "value", strings.TrimSpace(parts[4]), "error", parseErr.Error())
		}
		durationMs, parseErr := strconv.ParseInt(strings.TrimSpace(parts[8]), 10, 64)
		if parseErr != nil {
			slog.Warn("mssql: failed to parse duration", "value", strings.TrimSpace(parts[8]), "error", parseErr.Error())
		}

		results = append(results, BackupResult{
			InstanceName: instance,
			DatabaseName: strings.TrimSpace(parts[0]),
			BackupType:   strings.TrimSpace(parts[1]),
			BackupFile:   strings.TrimSpace(parts[2]),
			SizeBytes:    sizeBytes,
			Compressed:   compressedSize > 0 && compressedSize < sizeBytes,
			FirstLSN:     strings.TrimSpace(parts[5]),
			LastLSN:      strings.TrimSpace(parts[6]),
			DatabaseLSN:  strings.TrimSpace(parts[7]),
			DurationMs:   durationMs,
		})
	}

	return results, nil
}
