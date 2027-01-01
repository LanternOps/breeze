package watchdog

import (
	"debug/elf"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"sort"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// ErrNoAgentBackup is returned by Repair when the installed binary is missing
// or damaged and none of the backups can take its place.
var ErrNoAgentBackup = errors.New("no usable backup of the agent binary")

// AgentBinary is the installed agent binary of a Linux device, and what it can
// be restored from. A service manager cannot start an agent whose binary is
// missing or incomplete, however often it is asked to.
type AgentBinary struct {
	Path string
	// ServiceFile is the agent's service definition. Uninstalling removes it
	// before the binary, so without it a missing binary is meant to be missing.
	ServiceFile string
	// Backups are the copies the updaters keep of the binary they replace.
	Backups []string
	// Restore puts a backup in place of the installed binary.
	Restore func(backup string) error
}

// BinaryRepair is what Repair found and did.
type BinaryRepair struct {
	Problem  string   // what is wrong with the installed binary; empty if nothing is
	Restored string   // the backup now installed; empty if none is
	Rejected []string // backups that were not usable, each with the reason
}

// Repair restores the newest usable backup if the installed binary is missing
// or plainly damaged. It leaves everything else alone: a binary it cannot
// read, a link and a wrapper script may all be what someone put there, and a
// backup is an older version than the binary it replaces.
func (b AgentBinary) Repair() (BinaryRepair, error) {
	var repair BinaryRepair
	if _, err := os.Stat(b.ServiceFile); err != nil {
		return repair, nil
	}
	repair.Problem = installedBinaryProblem(b.Path)
	if repair.Problem == "" {
		return repair, nil
	}

	type candidate struct {
		path string
		info os.FileInfo
	}
	var usable []candidate
	for _, path := range b.Backups {
		info, err := checkBackup(path)
		switch {
		case err == nil:
			usable = append(usable, candidate{path, info})
		case !os.IsNotExist(err):
			repair.Rejected = append(repair.Rejected, fmt.Sprintf("%s: %v", path, err))
		}
	}
	if len(usable) == 0 {
		return repair, ErrNoAgentBackup
	}
	sort.SliceStable(usable, func(i, j int) bool {
		return usable[i].info.ModTime().After(usable[j].info.ModTime())
	})
	if err := b.Restore(usable[0].path); err != nil {
		return repair, fmt.Errorf("restore %s: %w", usable[0].path, err)
	}
	repair.Restored = usable[0].path
	return repair, nil
}

// installedBinaryProblem says why the binary at path cannot be started, or ""
// if nothing shows that it cannot.
func installedBinaryProblem(path string) string {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "missing"
	}
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	if script, err := isScript(f); err != nil || script {
		return ""
	}
	var damage *damagedError
	if _, err := checkExecutable(f, info.Size()); errors.As(err, &damage) {
		return damage.reason
	}
	// An updater that sets the mode after the copy leaves this when it is
	// interrupted, so the content cannot be trusted either.
	if info.Mode().Perm()&0o111 == 0 {
		return "not executable"
	}
	return ""
}

// checkBackup accepts a complete executable for this processor that only the
// agent's own account can have written.
func checkBackup(path string) (os.FileInfo, error) {
	f, info, err := agentfile.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	machine, err := checkExecutable(f, info.Size())
	if err != nil {
		return nil, err
	}
	if want, ok := nativeMachines[runtime.GOARCH]; !ok || machine != want {
		return nil, fmt.Errorf("built for %s, not for this device", machine)
	}
	return info, nil
}

var nativeMachines = map[string]elf.Machine{
	"amd64": elf.EM_X86_64,
	"arm64": elf.EM_AARCH64,
}

func isScript(r io.ReaderAt) (bool, error) {
	var start [2]byte
	if _, err := r.ReadAt(start[:], 0); err != nil && !errors.Is(err, io.EOF) {
		return false, err
	}
	return string(start[:]) == "#!", nil
}

// damagedError is a file that was read and is not a complete executable, as
// opposed to one that could not be read.
type damagedError struct{ reason string }

func (e *damagedError) Error() string { return e.reason }

// checkExecutable checks that every part the headers of a Linux executable
// name lies inside the file, and returns the processor it is built for. It
// does not read the parts themselves.
func checkExecutable(r io.ReaderAt, size int64) (elf.Machine, error) {
	if size == 0 {
		return 0, &damagedError{"empty"}
	}
	var magic [len(elf.ELFMAG)]byte
	if _, err := r.ReadAt(magic[:], 0); err != nil && !errors.Is(err, io.EOF) {
		return 0, err
	}
	if string(magic[:]) != elf.ELFMAG {
		return 0, &damagedError{"not a Linux executable"}
	}
	file, err := elf.NewFile(r)
	if err != nil {
		var format *elf.FormatError
		if errors.As(err, &format) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return 0, &damagedError{fmt.Sprintf("incomplete: its headers cannot be read (%v)", err)}
		}
		return 0, err
	}
	inFile := func(offset, length uint64) bool {
		return offset <= uint64(size) && length <= uint64(size)-offset
	}
	for _, p := range file.Progs {
		if !inFile(p.Off, p.Filesz) {
			return 0, &damagedError{fmt.Sprintf("incomplete: %d bytes, but it needs data past that", size)}
		}
	}
	for _, s := range file.Sections {
		if s.Type != elf.SHT_NOBITS && s.Type != elf.SHT_NULL && !inFile(s.Offset, s.FileSize) {
			return 0, &damagedError{fmt.Sprintf("incomplete: %d bytes, but section %s goes past that", size, s.Name)}
		}
	}
	return file.Machine, nil
}
