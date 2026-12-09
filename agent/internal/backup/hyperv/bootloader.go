package hyperv

import (
	"errors"
	"fmt"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/hosttool"
)

// espGptType is the GPT partition type of an EFI system partition.
const espGptType = "{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}"

// partitionVHDXScript mounts a new VHDX and lays it out the way a Gen 2 VM
// boots Windows (#7493): GPT (Initialize-Disk adds the MSR), a FAT32 EFI
// system partition, then an NTFS Windows partition on the rest of the disk.
// The ESP is formatted as a basic data partition and retyped afterwards, so
// formatting never depends on the Storage cmdlets accepting an ESP.
// The last output line is "<esp>,<windows>" (parsePartitionLetters).
func partitionVHDXScript(vhdxPath string) string {
	return fmt.Sprintf(`
$ErrorActionPreference = 'Stop'
$disk = Mount-VHD -Path '%s' -PassThru | Get-Disk
Initialize-Disk -Number $disk.Number -PartitionStyle GPT
$esp = New-Partition -DiskNumber $disk.Number -Size 260MB -AssignDriveLetter
Format-Volume -Partition $esp -FileSystem FAT32 -NewFileSystemLabel 'System' -Confirm:$false | Out-Null
Set-Partition -DiskNumber $disk.Number -PartitionNumber $esp.PartitionNumber -GptType '%s'
$part = New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel 'BreezeRestore' -Confirm:$false | Out-Null
$esp = Get-Partition -DiskNumber $disk.Number -PartitionNumber $esp.PartitionNumber
"$($esp.DriveLetter),$($part.DriveLetter)"
`, escapePSString(vhdxPath), espGptType)
}

// parsePartitionLetters reads partitionVHDXScript's last output line: two
// distinct single drive letters, ESP first.
func parsePartitionLetters(out string) (esp, win string, err error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	fields := strings.Split(strings.TrimSpace(lines[len(lines)-1]), ",")
	if len(fields) != 2 || !isDriveLetter(fields[0]) || !isDriveLetter(fields[1]) || strings.EqualFold(fields[0], fields[1]) {
		return "", "", fmt.Errorf("unexpected drive letters after partitioning: %q", out)
	}
	return fields[0], fields[1], nil
}

func isDriveLetter(s string) bool {
	return len(s) == 1 && s[0]|0x20 >= 'a' && s[0]|0x20 <= 'z'
}

// bcdbootCommand is the restore's boot-file step: the host's own
// bcdboot.exe, by absolute path from the host's System32
// (hosttool.SystemTool), copying the restored system's boot files from
// <win>:\Windows onto the EFI system partition <esp>:. It is never a bare
// name resolved through PATH and never a binary from the restored volume,
// the same rule the rebuild engine follows for bcdboot. Both letters come
// from parsePartitionLetters; anything else is refused.
func bcdbootCommand(esp, win string) (exe string, args []string, err error) {
	if !isDriveLetter(esp) || !isDriveLetter(win) || strings.EqualFold(esp, win) {
		return "", nil, fmt.Errorf("invalid drive letters: ESP %q, Windows %q", esp, win)
	}
	return hosttool.SystemTool("bcdboot.exe"), []string{win + `:\Windows`, "/s", esp + ":", "/f", "UEFI"}, nil
}

// bcdbootFailure describes a failed bcdboot run for the instant boot result
// (#7494): the exit code when bcdboot ran, otherwise the start error, plus
// bcdboot's own output. The output is reported to the server and stored as
// jsonb, so NULs (UTF-16 console output) are dropped, line breaks folded, and
// the text bounded by truncateReported.
func bcdbootFailure(exe string, out []byte, err error) error {
	detail := strings.Join(strings.Fields(strings.ReplaceAll(string(out), "\x00", "")), " ")
	if detail != "" {
		detail = ": " + truncateReported(detail)
	}
	var exit interface{ ExitCode() int }
	if errors.As(err, &exit) && exit.ExitCode() > 0 {
		return fmt.Errorf("bcdboot (%s) exited with code %d%s", exe, exit.ExitCode(), detail)
	}
	return fmt.Errorf("bcdboot (%s): %w%s", exe, err, detail)
}
