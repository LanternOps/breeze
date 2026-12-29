package mssql

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// This file holds the body of RunBackup (backup.go, windows-only). It carries
// no build tag so the whole sequence, from the statement to reading the
// header, has unit test coverage on every platform.

// validateSQLIdentifier ensures a SQL identifier (a database name) contains
// only safe characters: alphanumeric, underscore, hyphen, dot, space.
// This prevents T-SQL injection via crafted identifiers.
func validateSQLIdentifier(name string) error {
	for _, r := range name {
		allowed := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' || r == ' '
		if !allowed {
			return fmt.Errorf("invalid character %q in SQL identifier %q", r, name)
		}
	}
	return nil
}

// runBackup is RunBackup without its unused output path.
func runBackup(instance, database, backupType string) (*BackupResult, error) {
	if instance == "" {
		return nil, fmt.Errorf("%w: instance name is required", ErrBackupFailed)
	}
	if database == "" {
		return nil, fmt.Errorf("%w: database name is required", ErrBackupFailed)
	}
	if err := validateInstanceName(instance); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBackupFailed, err)
	}
	if err := validateSQLIdentifier(database); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBackupFailed, err)
	}

	start := time.Now()
	serverName := buildServerName(instance)

	var ext string
	switch backupType {
	case "full":
		ext = ".bak"
	case "differential":
		ext = ".bak"
	case "log":
		ext = ".trn"
	default:
		return nil, fmt.Errorf("%w: unsupported backup type %q", ErrBackupFailed, backupType)
	}

	targetDir, err := resolveBackupTargetDir(instance, serverName)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve backup target directory: %v", ErrBackupFailed, err)
	}

	timestamp := time.Now().Format("20060102_150405")
	filename := fmt.Sprintf("%s_%s_%s%s", database, backupType, timestamp, ext)
	backupFile := filepath.Join(targetDir, filename)

	edition, editionErr := queryEdition(serverName)
	if editionErr != nil {
		slog.Warn("mssql: failed to determine edition for compression decision; will attempt WITH COMPRESSION and fall back on Msg 1844",
			"instance", instance, "error", editionErr.Error())
	}
	includeCompression := !isExpressEdition(edition)

	slog.Info("mssql backup starting",
		"instance", instance,
		"database", database,
		"type", backupType,
		"file", backupFile,
		"edition", edition,
		"compression", includeCompression,
	)

	out, compressed, err := executeBackupStatement(serverName, database, backupFile, backupType, includeCompression)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBackupFailed, err)
	}

	// Check for errors in output
	if containsSqlError(out) {
		return nil, fmt.Errorf("%w: %s", ErrBackupFailed, extractSqlError(out))
	}

	duration := time.Since(start)

	// Get file size
	var sizeBytes int64
	if info, statErr := os.Stat(backupFile); statErr == nil {
		sizeBytes = info.Size()
	}

	result := &BackupResult{
		InstanceName: instance,
		DatabaseName: database,
		BackupType:   backupType,
		BackupFile:   backupFile,
		SizeBytes:    sizeBytes,
		Compressed:   compressed,
		DurationMs:   duration.Milliseconds(),
	}

	// Log positions from the backup header. A backup whose header cannot be
	// read is still a good backup.
	readBackupHeader(serverName, backupFile, result)

	slog.Info("mssql backup completed",
		"instance", instance,
		"database", database,
		"type", backupType,
		"file", backupFile,
		"sizeBytes", sizeBytes,
		"compressed", compressed,
		"durationMs", duration.Milliseconds(),
	)

	return result, nil
}

// queryEdition returns the instance's SERVERPROPERTY('Edition') value, e.g.
// "Express Edition (64-bit)".
func queryEdition(serverName string) (string, error) {
	out, err := runSqlcmd(serverName, "SELECT SERVERPROPERTY('Edition')")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(parseSqlcmdSingleValue(out)), nil
}
