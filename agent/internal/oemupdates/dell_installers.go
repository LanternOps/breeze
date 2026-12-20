package oemupdates

import (
	"context"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/procident"
)

// Hung vendor sub-installer watch (#14541 item 7).
//
// In the lab the Intel graphics package's Installer.exe refused ("Bitlocker
// cannot be enabled") and then sat idle in silent mode for more than 12
// minutes, with no output from dcu-cli and no CPU. DCU waits for it without a
// limit, so the run would have held the flash guard until the command timed
// out. The packages run under Dell's own service, not under dcu-cli, so they
// are found by where they run from (installerProbe).
//
// A package is hung when, for installerHangAfter, dcu-cli printed nothing, the
// item being installed stayed the same, the same package processes ran, and
// they and the Windows installer services used less than installerHangCPU of
// CPU between them. It is ended and its item reported failed with errorCode
// installer_hung. Only a driver or application item is ever ended: never a BIOS
// or firmware package, and never an item the scan did not label, which may be
// dock firmware (Dell docks ignore the category filter).
const (
	installerHangAfter = 15 * time.Minute
	installerHangCPU   = 2 * time.Second
	installerHangPoll  = 30 * time.Second
)

// installerSample is one look at the vendor package processes.
type installerSample struct {
	// CPU is the CPU time used so far by the package processes, their
	// descendants and the Windows installer services (msiexec, drvinst).
	CPU time.Duration
	// Packages are the running package processes and their descendants.
	Packages []procident.Ref
}

// installerProbe finds and ends the vendor package processes. Nil watches
// nothing.
type installerProbe interface {
	// Sample looks at the package whose file name carries releaseID (Dell
	// names a driver package "<name>_<ID>_<platform>_<version>.EXE", captured
	// 2026-12-19) and its descendants. A package named without the id, as the
	// BIOS package is ("OptiPlex_7060_1.32.0.exe"), is never matched.
	Sample(releaseID string) (installerSample, error)
	// End terminates the given processes, descendants first, each only if it is
	// still that process.
	End(pkgs []procident.Ref) error
}

// hangWatch is the hang rule over successive samples. Any change restarts the
// quiet window.
type hangWatch struct {
	since      time.Time
	cpuAtStart time.Duration
	outAtStart int64
	item       string
	pkgs       string
}

func (w *hangWatch) observe(now time.Time, outSize int64, item string, s installerSample) bool {
	pkgs := refsKey(s.Packages)
	if w.since.IsZero() || outSize != w.outAtStart || item != w.item || pkgs != w.pkgs ||
		s.CPU < w.cpuAtStart || s.CPU-w.cpuAtStart >= installerHangCPU {
		*w = hangWatch{since: now, cpuAtStart: s.CPU, outAtStart: outSize, item: item, pkgs: pkgs}
		return false
	}
	return len(s.Packages) > 0 && now.Sub(w.since) >= installerHangAfter
}

func refsKey(refs []procident.Ref) string {
	keys := make([]string, 0, len(refs))
	for _, r := range refs {
		keys = append(keys, strconv.FormatInt(int64(r.PID), 10)+"@"+strconv.FormatInt(r.CreatedMs, 10))
	}
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

// dellInstallingLine is dcu-cli's per-item progress (captured, W10):
// "Installing updates (<k> of <m>). Update Name: <title>".
const dellInstallingPrefix = "Installing updates ("

func dellInstallingTitle(line string) (string, bool) {
	if !strings.HasPrefix(line, dellInstallingPrefix) {
		return "", false
	}
	_, title, ok := strings.Cut(line, "Update Name: ")
	if !ok {
		return "", false
	}
	return strings.TrimSpace(title), true
}

// hungItem is a package the watch ended.
type hungItem struct{ id, title, version, category string }

// installerWatch runs beside one /applyUpdates.
type installerWatch struct {
	lane    *dellLane
	outPath string
	types   map[string]string

	mu   sync.Mutex
	hung []hungItem
}

// watchInstallers starts the watch and returns the function that stops it and
// hands back what it ended. With no probe or no output file it watches nothing.
func (l *dellLane) watchInstallers(ctx context.Context, outPath string, types map[string]string) func() []hungItem {
	if l.host.installers == nil || outPath == "" {
		return func() []hungItem { return nil }
	}
	w := &installerWatch{lane: l, outPath: outPath, types: types}
	ticks, stopTicks := l.hangTicker()
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		var hw hangWatch
		for {
			select {
			case <-ctx.Done():
				return
			case at := <-ticks:
				w.poll(&hw, at)
			}
		}
	}()
	return func() []hungItem {
		cancel()
		<-done
		stopTicks()
		w.mu.Lock()
		defer w.mu.Unlock()
		return append([]hungItem(nil), w.hung...)
	}
}

func (l *dellLane) hangTicker() (<-chan time.Time, func()) {
	if l.hangTicks != nil {
		return l.hangTicks()
	}
	t := time.NewTicker(installerHangPoll)
	return t.C, t.Stop
}

// poll takes one look. The output file is untrusted vendor text, read bounded.
func (w *installerWatch) poll(hw *hangWatch, at time.Time) {
	out, _, err := readBounded(w.outPath, defaultStdoutLimit)
	if err != nil {
		*hw = hangWatch{}
		return
	}
	item, ok := w.currentItem(out)
	if !ok || (item.category != CategoryDriver && item.category != CategoryApplication) {
		*hw = hangWatch{} // nothing that may be ended is installing
		return
	}
	sample, err := w.lane.host.installers.Sample(item.id)
	if err != nil {
		log.Debug("vendor package processes unreadable; the hang watch waits", "error", err.Error())
		*hw = hangWatch{}
		return
	}
	if !hw.observe(at, int64(len(out)), item.id, sample) {
		return
	}
	log.Warn("a vendor package showed no output and no CPU for the hang bound; ending it",
		"lane", LaneDell, "update", item.id, "bound", installerHangAfter.String(), "processes", len(sample.Packages))
	if err := w.lane.host.installers.End(sample.Packages); err != nil {
		log.Warn("could not end a hung vendor package", "update", item.id, "error", err.Error())
	}
	w.mu.Lock()
	w.hung = append(w.hung, item)
	w.mu.Unlock()
	*hw = hangWatch{}
}

// currentItem is the item named by the last progress line, with its id and
// version from the selection and its category from the scan.
func (w *installerWatch) currentItem(out []byte) (hungItem, bool) {
	rep := readDellApply(out)
	title := ""
	for _, line := range dellLines(out) {
		if t, ok := dellInstallingTitle(line); ok {
			title = t
		}
	}
	if title == "" {
		return hungItem{}, false
	}
	for _, s := range rep.selected {
		if strings.TrimSpace(s.title) == title {
			category, known := w.types[s.id]
			if !known {
				return hungItem{}, false
			}
			return hungItem{id: s.id, title: s.title, version: s.version, category: category}, true
		}
	}
	return hungItem{}, false
}

// applyHung fails the items of packages the watch ended. DCU may still report
// such a package as installed (the lab's graphics package fell back to an
// app-only install and said SUCCESS with the driver unchanged), so its word
// does not stand.
func applyHung(res RunResult, hung []hungItem) RunResult {
	if len(hung) == 0 {
		return res
	}
	// One item per package, matched on the title as the result carries it.
	byTitle := map[string]hungItem{}
	var unique []hungItem
	seen := map[string]bool{}
	for _, h := range hung {
		if seen[h.id] {
			continue
		}
		seen[h.id] = true
		unique = append(unique, h)
		byTitle[sanitizeToolText(h.title, maxItemTitle)] = h
	}
	if len(res.Items) == 0 {
		for _, h := range unique {
			res.Items = append(res.Items, Item{Title: sanitizeToolText(h.title, maxItemTitle), Category: h.category,
				Version: sanitizeToolText(h.version, maxVersionLen), Result: ItemFailed})
		}
	} else {
		for i, it := range res.Items {
			if _, ok := byTitle[it.Title]; ok {
				res.Items[i].Result = ItemFailed
			}
		}
	}
	failed := 0
	for _, it := range res.Items {
		if it.Result == ItemFailed {
			failed++
		}
	}
	switch res.Outcome {
	case OutcomeSuccess, OutcomeSuccessRebootRequired, OutcomePartial, OutcomeNoUpdates:
		if failed == len(res.Items) {
			res.Outcome = OutcomeFailed
		} else {
			res.Outcome = OutcomePartial
		}
	}
	res.ErrorCode = strPtr("installer_hung")
	return res
}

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

// packageNamesRelease reports whether a package file name carries releaseID
// as one of its "_"-separated fields.
func packageNamesRelease(name, releaseID string) bool {
	if releaseID == "" {
		return false
	}
	for _, field := range strings.Split(strings.TrimSuffix(strings.ToUpper(name), ".EXE"), "_") {
		if field == strings.ToUpper(releaseID) {
			return true
		}
	}
	return false
}
