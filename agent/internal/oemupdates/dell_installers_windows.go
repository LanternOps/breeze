//go:build windows

package oemupdates

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v3/process"

	"github.com/breeze-rmm/agent/internal/procident"
)

// systemInstallers finds Dell's update package processes by the folders
// Dell's service runs them from, plus their descendants, and the Windows
// installer services they hand work to.
type systemInstallers struct{ roots []string }

// dellPackageRoots is where Dell's service runs update packages from (each
// package under Downloads; its payload, extracted under Dell\drivers, runs as
// the package's child; captured 2026-12-19).
func dellPackageRoots() []string {
	base := os.Getenv("ProgramData")
	if base == "" {
		return nil
	}
	return []string{strings.TrimRight(base, `\`) + `\Dell\UpdateService\Downloads\`}
}

func newSystemInstallers() installerProbe {
	roots := dellPackageRoots()
	if len(roots) == 0 {
		return nil
	}
	return systemInstallers{roots: roots}
}

// installerServices do a package's work outside its own process tree; their
// CPU counts as the package working.
var installerServices = map[string]bool{"msiexec.exe": true, "drvinst.exe": true}

func (s systemInstallers) Sample(releaseID string) (installerSample, error) {
	procs, err := process.Processes()
	if err != nil {
		return installerSample{}, err
	}
	children := map[int32][]*process.Process{}
	var packages []*process.Process
	var sample installerSample
	counted := map[int32]bool{}
	for _, p := range procs {
		if ppid, err := p.Ppid(); err == nil {
			children[ppid] = append(children[ppid], p)
		}
		if name, err := p.Name(); err == nil && installerServices[strings.ToLower(name)] {
			sample.CPU += cpuTime(p)
			counted[p.Pid] = true
		}
		if exe, err := p.Exe(); err == nil && s.isPackage(exe) && packageNamesRelease(filepath.Base(exe), releaseID) {
			packages = append(packages, p)
		}
	}
	seen := map[int32]bool{}
	var walk func(p *process.Process, parentCreated int64)
	walk = func(p *process.Process, parentCreated int64) {
		if seen[p.Pid] {
			return
		}
		created, err := p.CreateTime()
		// A process older than its recorded parent is not its child: the
		// parent's id was reused.
		if err != nil || created < parentCreated {
			return
		}
		seen[p.Pid] = true
		sample.Packages = append(sample.Packages, procident.Ref{PID: p.Pid, CreatedMs: created})
		if !counted[p.Pid] {
			sample.CPU += cpuTime(p)
			counted[p.Pid] = true
		}
		for _, c := range children[p.Pid] {
			walk(c, created)
		}
	}
	for _, p := range packages {
		walk(p, 0)
	}
	return sample, nil
}

func (s systemInstallers) isPackage(exe string) bool {
	lower := strings.ToLower(exe)
	for _, root := range s.roots {
		if strings.HasPrefix(lower, strings.ToLower(root)) {
			return true
		}
	}
	return false
}

func cpuTime(p *process.Process) time.Duration {
	t, err := p.Times()
	if err != nil {
		return 0
	}
	return time.Duration((t.User + t.System) * float64(time.Second))
}

// End terminates descendants first (Sample lists parents before children),
// each only while it is still the process that was sampled.
func (s systemInstallers) End(pkgs []procident.Ref) error {
	var errs []error
	for i := len(pkgs) - 1; i >= 0; i-- {
		ref := pkgs[i]
		p, err := process.NewProcess(ref.PID)
		if err != nil {
			continue // already gone
		}
		if created, err := p.CreateTime(); err != nil || created != ref.CreatedMs {
			continue
		}
		if err := p.Kill(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
