package updater

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/breeze-rmm/agent/internal/psscript"
)

type windowsRollbackOperation string

const (
	windowsRollbackSwap    windowsRollbackOperation = "swap"
	windowsRollbackRecover windowsRollbackOperation = "recover"
)

type windowsRollbackScriptOptions struct {
	JournalPath string
	Journal     rollbackSwapJournal
	Operation   windowsRollbackOperation
	// BackupDigests holds the SHA-256 (lowercase hex) of each journal
	// entry's backup, taken by the agent from the checked file
	// (rollbackBackupDigests). The helper copies a backup only when the
	// bytes it reads have this digest.
	BackupDigests []string
}

func rollbackJournalPayload(journal rollbackSwapJournal, state string, next int) (string, error) {
	journal.State = state
	journal.Next = next
	payload, err := json.Marshal(journal)
	if err != nil {
		return "", err
	}
	return psscript.EscapeSingleQuoted(string(payload)), nil
}

func appendWindowsRecovery(lines []string, journal rollbackSwapJournal, digests []string, journalPath string, indent string) []string {
	// Every backup is checked before the first copy, so a backup that no
	// longer matches stops recovery before any live file changes.
	for index, entry := range journal.Artifacts {
		lines = append(lines, fmt.Sprintf("%sTest-RecoveryFile '%s' '%s'", indent, psscript.EscapeSingleQuoted(entry.BackupPath), psscript.EscapeSingleQuoted(digests[index])))
	}
	for index, entry := range journal.Artifacts {
		recoveryPath := entry.LivePath + ".breeze-recover-" + rollbackPathToken(journal.DirectiveID)
		lines = append(lines,
			fmt.Sprintf("%sCopy-RecoveryFile '%s' '%s' '%s'", indent, psscript.EscapeSingleQuoted(entry.BackupPath), psscript.EscapeSingleQuoted(recoveryPath), psscript.EscapeSingleQuoted(digests[index])),
			fmt.Sprintf("%sMove-WriteThrough '%s' '%s'", indent, psscript.EscapeSingleQuoted(recoveryPath), psscript.EscapeSingleQuoted(entry.LivePath)),
		)
	}
	for _, entry := range journal.Artifacts {
		lines = append(lines,
			fmt.Sprintf("%sRemove-Item -LiteralPath '%s' -Force -ErrorAction SilentlyContinue", indent, psscript.EscapeSingleQuoted(entry.BackupPath)),
			fmt.Sprintf("%sRemove-Item -LiteralPath '%s' -Force -ErrorAction SilentlyContinue", indent, psscript.EscapeSingleQuoted(entry.NewPath)),
		)
	}
	return append(lines, fmt.Sprintf("%sRemove-Item -LiteralPath '%s' -Force -ErrorAction SilentlyContinue", indent, psscript.EscapeSingleQuoted(journalPath)))
}

// buildWindowsRollbackScript renders the detached, stop-before-mutate helper
// used for both the target-set swap and old-set recovery on Windows. Journal
// updates and executable replacements use write-through handles/primitives so
// a reboot cannot acknowledge a boundary that was only buffered in memory.
func buildWindowsRollbackScript(opts windowsRollbackScriptOptions) (string, error) {
	if opts.JournalPath == "" || opts.Journal.SchemaVersion != 1 || strings.TrimSpace(opts.Journal.DirectiveID) == "" || len(opts.Journal.Artifacts) == 0 {
		return "", fmt.Errorf("invalid Windows rollback journal")
	}
	if opts.Operation != windowsRollbackSwap && opts.Operation != windowsRollbackRecover {
		return "", fmt.Errorf("invalid Windows rollback operation")
	}
	// Both operations can copy backups: recovery always, the swap when it
	// fails part way and restores the old set.
	if len(opts.BackupDigests) != len(opts.Journal.Artifacts) {
		return "", fmt.Errorf("the Windows rollback script needs a digest for every backup")
	}
	for _, digest := range opts.BackupDigests {
		if !validDirectiveDigest(digest) || digest != strings.ToLower(digest) {
			return "", fmt.Errorf("invalid Windows rollback backup digest")
		}
	}

	lines := []string{
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -TypeDefinition @'",
		"using System;",
		"using System.Runtime.InteropServices;",
		"public static class BreezeRollbackNative {",
		"  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)]",
		"  public static extern bool MoveFileEx(string existingName, string newName, int flags);",
		"}",
		"'@",
		"function Move-WriteThrough([string]$source, [string]$target) {",
		"  if (-not [BreezeRollbackNative]::MoveFileEx($source, $target, 9)) {",
		"    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())",
		"  }",
		"}",
		"function Write-RollbackJournal([string]$payload) {",
		fmt.Sprintf("  $tempPath = '%s.tmp-' + $PID", psscript.EscapeSingleQuoted(opts.JournalPath)),
		"  $bytes = [Text.UTF8Encoding]::new($false).GetBytes($payload)",
		"  $stream = [IO.FileStream]::new($tempPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)",
		"  try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }",
		fmt.Sprintf("  Move-WriteThrough $tempPath '%s'", psscript.EscapeSingleQuoted(opts.JournalPath)),
		"}",
		// Get-StreamDigest hashes an open stream; the callers open the backup
		// sharing it for reading only, so nothing can change it while open.
		"function Get-StreamDigest([IO.Stream]$reader) {",
		"  $sha = [Security.Cryptography.SHA256]::Create()",
		"  try { return (-join ($sha.ComputeHash($reader) | ForEach-Object { $_.ToString('x2') })) } finally { $sha.Dispose() }",
		"}",
		"function Test-RecoveryFile([string]$source, [string]$expected) {",
		"  $reader = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)",
		"  try { $actual = Get-StreamDigest $reader } finally { $reader.Dispose() }",
		"  if ($actual -ne $expected) { throw \"rollback backup $source does not match the checked backup\" }",
		"}",
		// Copy-RecoveryFile hashes and copies through one handle: the bytes
		// copied are the bytes that matched.
		"function Copy-RecoveryFile([string]$source, [string]$target, [string]$expected) {",
		"  Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue",
		"  $reader = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)",
		"  try {",
		"    $actual = Get-StreamDigest $reader",
		"    if ($actual -ne $expected) { throw \"rollback backup $source does not match the checked backup\" }",
		"    $reader.Position = 0",
		"    $writer = [IO.FileStream]::new($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)",
		"    try { $reader.CopyTo($writer); $writer.Flush($true) } finally { $writer.Dispose() }",
		"  } finally { $reader.Dispose() }",
		"}",
		"Start-Sleep -Seconds 2",
		"try {",
		"  Stop-Service -Name 'BreezeWatchdog' -Force -ErrorAction SilentlyContinue",
		"  Stop-Service -Name 'BreezeAgent' -Force -ErrorAction SilentlyContinue",
		"  Get-Process -Name 'breeze-agent','breeze-helper','breeze-user-helper','breeze-desktop-helper','breeze-viewer','breeze-watchdog','breeze-backup' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
		"  Start-Sleep -Seconds 2",
	}

	if opts.Operation == windowsRollbackSwap {
		for index, entry := range opts.Journal.Artifacts {
			payload, err := rollbackJournalPayload(opts.Journal, "swapping", index)
			if err != nil {
				return "", err
			}
			lines = append(lines,
				fmt.Sprintf("  Write-RollbackJournal '%s'", payload),
				fmt.Sprintf("  Move-WriteThrough '%s' '%s'", psscript.EscapeSingleQuoted(entry.NewPath), psscript.EscapeSingleQuoted(entry.LivePath)),
			)
		}
		payload, err := rollbackJournalPayload(opts.Journal, "swapped", len(opts.Journal.Artifacts))
		if err != nil {
			return "", err
		}
		lines = append(lines, fmt.Sprintf("  Write-RollbackJournal '%s'", payload))
	} else {
		lines = appendWindowsRecovery(lines, opts.Journal, opts.BackupDigests, opts.JournalPath, "  ")
	}

	lines = append(lines,
		"  Start-Service -Name 'BreezeAgent'",
		"  Start-Service -Name 'BreezeWatchdog' -ErrorAction SilentlyContinue",
		"} catch {",
	)
	if opts.Operation == windowsRollbackSwap {
		// A partial target swap must never be restarted. Restore every old
		// component while all owned processes are still stopped.
		lines = appendWindowsRecovery(lines, opts.Journal, opts.BackupDigests, opts.JournalPath, "  ")
	}
	lines = append(lines,
		"  Start-Service -Name 'BreezeAgent' -ErrorAction SilentlyContinue",
		"  Start-Service -Name 'BreezeWatchdog' -ErrorAction SilentlyContinue",
		"}",
		"Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
	)
	return strings.Join(lines, "\r\n"), nil
}
