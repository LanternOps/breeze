package hyperv

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/hosttool"
)

// partitionVHDXScript mounts a new VHDX and lays it out the way a Gen 2 VM
// boots Windows (#7493): GPT (Initialize-Disk adds the MSR), a FAT32 EFI
// system partition, then an NTFS Windows partition on the rest of the disk.
// The ESP is formatted as a basic data partition and retyped afterwards, so
// formatting never depends on the Storage cmdlets accepting an ESP.
// FAT32 carries no ACL and protectVolumeRoot guards only the Windows volume,
// so the ESP gets no drive letter here: configureBootLoader mounts it by its
// volume GUID path only for the bcdboot run. The last output line is
// "<esp volume GUID path>,<windows letter>" (parsePartitionLayout).
func partitionVHDXScript(vhdxPath string) string {
	return fmt.Sprintf(`
$ErrorActionPreference = 'Stop'
$disk = Mount-VHD -Path '%s' -PassThru | Get-Disk
Initialize-Disk -Number $disk.Number -PartitionStyle GPT
$esp = New-Partition -DiskNumber $disk.Number -Size 260MB
$espVolume = (Format-Volume -Partition $esp -FileSystem FAT32 -NewFileSystemLabel 'System' -Confirm:$false).Path
Set-Partition -DiskNumber $disk.Number -PartitionNumber $esp.PartitionNumber -GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
$part = New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel 'BreezeRestore' -Confirm:$false | Out-Null
"$espVolume,$($part.DriveLetter)"
`, escapePSString(vhdxPath))
}

var volumeGUIDPath = regexp.MustCompile(`^\\\\\?\\Volume\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}\\$`)

// parsePartitionLayout reads partitionVHDXScript's last output line: the
// ESP's volume GUID path (\\?\Volume{GUID}\) and the Windows volume's letter.
func parsePartitionLayout(out string) (espVolume, win string, err error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	fields := strings.Split(strings.TrimSpace(lines[len(lines)-1]), ",")
	if len(fields) != 2 || !volumeGUIDPath.MatchString(fields[0]) || !isDriveLetter(fields[1]) {
		return "", "", fmt.Errorf("unexpected partition layout output: %q", out)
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
// the same rule the rebuild engine follows for bcdboot. /p keeps the host's
// UEFI boot order, as the rebuild engine does for a VHDX. Anything but two
// distinct drive letters is refused.
func bcdbootCommand(esp, win string) (exe string, args []string, err error) {
	if !isDriveLetter(esp) || !isDriveLetter(win) || strings.EqualFold(esp, win) {
		return "", nil, fmt.Errorf("invalid drive letters: ESP %q, Windows %q", esp, win)
	}
	return hosttool.SystemTool("bcdboot.exe"), []string{win + `:\Windows`, "/s", esp + ":", "/f", "UEFI", "/p"}, nil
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
