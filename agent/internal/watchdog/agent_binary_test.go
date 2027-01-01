//go:build !windows

package watchdog

import (
	"bytes"
	"context"
	"debug/elf"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func nativeMachine() elf.Machine {
	if runtime.GOARCH == "arm64" {
		return elf.EM_AARCH64
	}
	return elf.EM_X86_64
}

// testELF is a complete executable for machine: one loaded segment that ends
// with the file, filled with fill so that two of them can be told apart.
func testELF(machine elf.Machine, fill byte) []byte {
	const headers, size = 64 + 56, 4096
	var buf bytes.Buffer
	ident := [elf.EI_NIDENT]byte{0x7f, 'E', 'L', 'F', byte(elf.ELFCLASS64), byte(elf.ELFDATA2LSB), byte(elf.EV_CURRENT)}
	_ = binary.Write(&buf, binary.LittleEndian, elf.Header64{
		Ident: ident, Type: uint16(elf.ET_EXEC), Machine: uint16(machine), Version: uint32(elf.EV_CURRENT),
		Phoff: 64, Ehsize: 64, Phentsize: 56, Phnum: 1, Shentsize: 64,
	})
	_ = binary.Write(&buf, binary.LittleEndian, elf.Prog64{
		Type: uint32(elf.PT_LOAD), Flags: uint32(elf.PF_R | elf.PF_X), Filesz: size, Memsz: size, Align: 4096,
	})
	return append(buf.Bytes(), bytes.Repeat([]byte{fill}, size-headers)...)
}

type agentInstall struct {
	t        *testing.T
	dir      string
	bin      AgentBinary
	restores []string
}

// newAgentInstall is a device with its service file and no binary at all.
func newAgentInstall(t *testing.T) *agentInstall {
	t.Helper()
	dir := t.TempDir()
	in := &agentInstall{t: t, dir: dir}
	in.bin = AgentBinary{
		Path:        filepath.Join(dir, "breeze-agent"),
		ServiceFile: filepath.Join(dir, "breeze-agent.service"),
		Backups:     []string{filepath.Join(dir, "data.backup"), filepath.Join(dir, "breeze-agent.bak")},
		Restore: func(backup string) error {
			in.restores = append(in.restores, filepath.Base(backup))
			data, err := os.ReadFile(backup)
			if err != nil {
				return err
			}
			_ = os.Remove(in.bin.Path)
			return os.WriteFile(in.bin.Path, data, 0o755)
		},
	}
	in.write(in.bin.ServiceFile, []byte("[Service]\n"), 0o644)
	return in
}

func (in *agentInstall) write(path string, data []byte, mode os.FileMode) {
	in.t.Helper()
	if err := os.WriteFile(path, data, mode); err != nil {
		in.t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		in.t.Fatal(err)
	}
}

func (in *agentInstall) backup(i int, data []byte, age time.Duration) {
	in.t.Helper()
	in.write(in.bin.Backups[i], data, 0o755)
	at := time.Now().Add(-age)
	if err := os.Chtimes(in.bin.Backups[i], at, at); err != nil {
		in.t.Fatal(err)
	}
}

func (in *agentInstall) wantInstalled(want []byte) {
	in.t.Helper()
	got, err := os.ReadFile(in.bin.Path)
	if err != nil || !bytes.Equal(got, want) {
		in.t.Errorf("installed binary is not the expected one (%d bytes, %v)", len(got), err)
	}
}

func TestRepairRestoresAMissingOrDamagedBinary(t *testing.T) {
	good := testELF(nativeMachine(), 'g')
	broken := testELF(nativeMachine(), 'b')
	tests := []struct {
		name    string
		live    []byte // nil: no file
		mode    os.FileMode
		problem string
	}{
		{"missing", nil, 0, "missing"},
		{"empty", []byte{}, 0o755, "empty"},
		{"zeroed", make([]byte, len(broken)), 0o755, "not a Linux executable"},
		{"cut inside the headers", broken[:80], 0o755, "incomplete"},
		{"cut in half", broken[:len(broken)/2], 0o755, "incomplete"},
		{"one byte short", broken[:len(broken)-1], 0o755, "incomplete"},
		// The old updater set the mode after the copy, so a copy that was cut
		// short is never executable.
		{"not executable", broken, 0o644, "not executable"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			in := newAgentInstall(t)
			if tc.live != nil {
				in.write(in.bin.Path, tc.live, tc.mode)
			}
			in.backup(0, good, time.Hour)

			got, err := in.bin.Repair()
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(got.Problem, tc.problem) || got.Restored != in.bin.Backups[0] {
				t.Errorf("Repair = %+v, want problem %q restored from %s", got, tc.problem, in.bin.Backups[0])
			}
			in.wantInstalled(good)
		})
	}
}

// Restoring over a binary that works would put an older agent on a healthy
// device, so anything that is not plainly damaged is left alone.
func TestRepairLeavesOtherBinariesAlone(t *testing.T) {
	good := testELF(nativeMachine(), 'g')
	installed := testELF(nativeMachine(), 'i')
	tests := []struct {
		name  string
		setup func(in *agentInstall)
	}{
		{"complete", func(in *agentInstall) { in.write(in.bin.Path, installed, 0o755) }},
		{"wrapper script", func(in *agentInstall) { in.write(in.bin.Path, []byte("#!/bin/sh\nexec x\n"), 0o755) }},
		{"link to nothing", func(in *agentInstall) {
			if err := os.Symlink(filepath.Join(in.dir, "gone"), in.bin.Path); err != nil {
				t.Fatal(err)
			}
		}},
		{"link to a damaged file", func(in *agentInstall) {
			target := filepath.Join(in.dir, "elsewhere")
			in.write(target, installed[:100], 0o755)
			if err := os.Symlink(target, in.bin.Path); err != nil {
				t.Fatal(err)
			}
		}},
		{"folder", func(in *agentInstall) {
			if err := os.Mkdir(in.bin.Path, 0o755); err != nil {
				t.Fatal(err)
			}
		}},
		{"agent uninstalled", func(in *agentInstall) {
			if err := os.Remove(in.bin.ServiceFile); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			in := newAgentInstall(t)
			in.backup(0, good, time.Hour)
			tc.setup(in)
			got, err := in.bin.Repair()
			if err != nil || got.Problem != "" || got.Restored != "" || len(in.restores) != 0 {
				t.Errorf("Repair = %+v, %v after restores %v, want nothing done", got, err, in.restores)
			}
		})
	}
}

func TestRepairUsesTheNewestUsableBackup(t *testing.T) {
	older, newer := testELF(nativeMachine(), 'o'), testELF(nativeMachine(), 'n')
	foreign := testELF(elf.EM_RISCV, 'f')
	tests := []struct {
		name     string
		setup    func(in *agentInstall)
		want     []byte
		from     int
		rejected int
	}{
		{"newest", func(in *agentInstall) { in.backup(0, older, 2*time.Hour); in.backup(1, newer, time.Hour) }, newer, 1, 0},
		{"newest is damaged", func(in *agentInstall) {
			in.backup(0, older, 2*time.Hour)
			in.backup(1, newer[:len(newer)/2], time.Hour)
		}, older, 0, 1},
		{"newest is for another processor", func(in *agentInstall) {
			in.backup(0, older, 2*time.Hour)
			in.backup(1, foreign, time.Hour)
		}, older, 0, 1},
		{"newest can be written by every account", func(in *agentInstall) {
			in.backup(0, older, 2*time.Hour)
			in.backup(1, newer, time.Hour)
			if err := os.Chmod(in.bin.Backups[1], 0o777); err != nil {
				t.Fatal(err)
			}
		}, older, 0, 1},
		{"newest is a script", func(in *agentInstall) {
			in.backup(0, older, 2*time.Hour)
			in.backup(1, []byte("#!/bin/sh\n"), time.Hour)
		}, older, 0, 1},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			in := newAgentInstall(t)
			tc.setup(in)
			got, err := in.bin.Repair()
			if err != nil {
				t.Fatal(err)
			}
			if got.Restored != in.bin.Backups[tc.from] || len(got.Rejected) != tc.rejected {
				t.Errorf("Repair = %+v, want %s with %d rejected", got, in.bin.Backups[tc.from], tc.rejected)
			}
			in.wantInstalled(tc.want)
		})
	}
}

func TestRepairWithoutAUsableBackupReportsWhy(t *testing.T) {
	in := newAgentInstall(t)
	in.backup(1, []byte{}, time.Hour)
	got, err := in.bin.Repair()
	if !errors.Is(err, ErrNoAgentBackup) {
		t.Fatalf("Repair error = %v, want ErrNoAgentBackup", err)
	}
	if got.Problem != "missing" || len(got.Rejected) != 1 || len(in.restores) != 0 {
		t.Errorf("Repair = %+v, want a missing binary and one rejected backup", got)
	}
}

func TestRepairReportsAFailedRestore(t *testing.T) {
	in := newAgentInstall(t)
	in.backup(0, testELF(nativeMachine(), 'g'), time.Hour)
	full := errors.New("no space left on device")
	in.bin.Restore = func(string) error { return full }
	got, err := in.bin.Repair()
	if !errors.Is(err, full) || got.Restored != "" || got.Problem != "missing" {
		t.Errorf("Repair = %+v, %v, want the restore error and nothing restored", got, err)
	}
}

// Every recovery route must look at the binary before it asks the service
// manager to start it.
func TestRecoveryRunsTheRepairBeforeTheServiceAction(t *testing.T) {
	for name, act := range map[string]func(*RecoveryManager){
		"attempt":      func(r *RecoveryManager) { _, _ = r.Attempt(RecoveryRequest{}) },
		"ensure start": func(r *RecoveryManager) { _, _ = r.BestEffortEnsureStart(context.Background()) },
	} {
		t.Run(name, func(t *testing.T) {
			svc := &fakeStructuredController{}
			r := newTestRecovery(t, &fakeClock{now: time.Now()}, svc)
			callsAtRepair := -1
			r.SetBeforeService(func() { callsAtRepair = len(svc.calls) })
			act(r)
			if callsAtRepair != 0 || len(svc.calls) != 1 {
				t.Errorf("repair ran after %d service calls of %d, want 0 of 1", callsAtRepair, len(svc.calls))
			}
		})
	}
}
