package hyperv

import (
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/hosttool"
)

// Instant boot regenerates the boot files with the HOST's bcdboot.exe, by
// absolute path from the host's own System32 — the same rule the rebuild
// engine follows — never a bare name resolved through PATH and never a
// binary from the restored volume. bcdboot copies the restored system's boot
// files from <windows>:\Windows onto the EFI system partition (#7493).
func TestBcdbootCommand_RunsHostSystem32Binary(t *testing.T) {
	exe, args, err := bcdbootCommand("S", "E")
	if err != nil {
		t.Fatalf("bcdbootCommand: %v", err)
	}
	if want := hosttool.SystemTool("bcdboot.exe"); exe != want {
		t.Errorf("exe = %q, want the host's %q", exe, want)
	}
	if !strings.HasSuffix(strings.ToLower(exe), `\system32\bcdboot.exe`) || len(exe) < 3 || exe[1] != ':' {
		t.Errorf("exe = %q, want an absolute System32 path", exe)
	}
	if strings.HasPrefix(strings.ToUpper(exe), "E:") {
		t.Errorf("exe = %q resolves on the restored volume E:", exe)
	}
	if want := []string{`E:\Windows`, "/s", "S:", "/f", "UEFI", "/p"}; !reflect.DeepEqual(args, want) {
		t.Errorf("args = %q, want %q", args, want)
	}
}

// The drive letter comes from PowerShell output; anything but one ASCII
// letter is refused rather than passed on to bcdboot.
func TestBcdbootCommand_RefusesMalformedDriveLetter(t *testing.T) {
	for _, bad := range []string{"", "EF", "1", ":", `E:\`, "É"} {
		if exe, args, err := bcdbootCommand("S", bad); err == nil {
			t.Errorf("bcdbootCommand(S, %q) = %q %q, want an error", bad, exe, args)
		}
		if exe, args, err := bcdbootCommand(bad, "E"); err == nil {
			t.Errorf("bcdbootCommand(%q, E) = %q %q, want an error", bad, exe, args)
		}
	}
	if _, _, err := bcdbootCommand("E", "e"); err == nil {
		t.Error("bcdbootCommand(E, e) targets the Windows volume as the ESP, want an error")
	}
}

// Every PowerShell script in this package runs under the host's own
// powershell.exe by absolute path, never resolved through PATH — the restored
// volume has a drive letter while most of these scripts run.
func TestPowerShellExe_IsHostSystem32Binary(t *testing.T) {
	if got, want := powerShellExe(), hosttool.SystemTool(`WindowsPowerShell\v1.0\powershell.exe`); got != want {
		t.Errorf("powerShellExe() = %q, want %q", got, want)
	}
}

// #7493: a Gen 2 VM boots only from an EFI system partition. The restore disk
// gets a FAT32 ESP (GPT type c12a7328-...) beside the NTFS Windows volume.
// FAT32 has no ACL, so the ESP is created without a drive letter (it gets one
// only around bcdboot) and the script reports its volume GUID path instead.
func TestPartitionVHDXScript_CreatesEFISystemPartition(t *testing.T) {
	s := partitionVHDXScript(`C:\restore\it's.vhdx`)
	for _, want := range []string{
		`Mount-VHD -Path 'C:\restore\it''s.vhdx'`,
		"-PartitionStyle GPT",
		"-FileSystem FAT32",
		"-GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'",
		"-FileSystem NTFS",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("script does not contain %q:\n%s", want, s)
		}
	}
	if strings.Index(s, "FAT32") > strings.Index(s, "NTFS") {
		t.Error("the ESP must be created before the Windows partition takes the rest of the disk")
	}
	if n := strings.Count(s, "-AssignDriveLetter"); n != 1 {
		t.Errorf("script assigns %d drive letters, want 1 (the Windows volume only; the ESP stays unlettered):\n%s", n, s)
	}
	for line := range strings.SplitSeq(s, "\n") {
		if strings.Contains(line, "-AssignDriveLetter") && !strings.Contains(line, "-UseMaximumSize") {
			t.Errorf("a drive letter is assigned to a partition other than the Windows volume: %q", line)
		}
	}
}

func TestParsePartitionLayout(t *testing.T) {
	const vol = `\\?\Volume{0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9}\`
	esp, win, err := parsePartitionLayout("WARNING: noise\r\n" + vol + ",E\r\n")
	if err != nil || esp != vol || win != "E" {
		t.Fatalf("parsePartitionLayout = %q, %q, %v; want %q, E, nil", esp, win, err, vol)
	}
	for _, bad := range []string{
		"", "E", "S,E", vol, vol + ",", "," + "E", vol + ",E,F", vol + ",EE", vol + ",1",
		`\\?\Volume{0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9},E`,
		`\\?\Volume{not-a-guid}\,E`,
		`C:\,E`,
	} {
		if esp, win, err := parsePartitionLayout(bad); err == nil {
			t.Errorf("parsePartitionLayout(%q) = %q, %q; want an error", bad, esp, win)
		}
	}
}
