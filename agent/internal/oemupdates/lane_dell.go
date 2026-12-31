package oemupdates

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Dell Command Update lane (spec §5). The flags, output formats and installer
// behaviour here were checked against dcu-cli.exe 5.7.2.42 in the Dell lab wave
// (W10, OptiPlex 7060); see testdata/dell/README.md. The exit table is still
// Dell's documented one except where that capture confirmed a code.
//
// DCU refuses any -outputLog, -report or -exportSettings path under
// ProgramData, Program Files or Windows (exit 107, "reserved folder"), which is
// where every agent-owned directory lives. So the lane writes nothing: it reads
// the tool's stdout, bounded, as untrusted text. It never runs /configure, so
// the tool's own schedule and settings are never changed (#12267). The schedule
// mode is only read, from the registry (dell_schedule.go).

const dotnetDesktopRuntime = "dotnet_desktop_runtime"

// The tool's stdout goes to these files in the run's work directory, handed to
// dcu-cli directly, so a run that outlives the agent still leaves its report
// for the next start (#14541). DCU only refuses paths passed to its own
// -outputLog and -report options; it never sees these.
const (
	dellScanOut  = "dell-scan.out"
	dellApplyOut = "dell-apply.out"
)

// dellReturnCodeLine is dcu-cli's last stdout line (captured, W10 and
// 2026-12-19): "The program exited with return code: <n>". A finished run's
// exit code is read from it when the process was not the agent's to wait on.
var dellReturnCodeLine = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`^The program exited with return code: (-?\d{1,10})\s*$`)
})

// dellRange is the compiled supported range: the DSA-2026-309 floor, and the
// 5.x major the exit table below is written for. A payload can only narrow it.
var dellRange = VersionRange{Min: "5.7.1", MaxExclusive: "6.0.0"}

// dellExitCodes is keyed by tool major version, because Dell's exit codes
// differ across majors (§4.4). The 5.x table is from the 5.x CLI guide.
var dellExitCodes = map[uint64]map[int64]Outcome{
	5: {
		0:    OutcomeSuccess,
		1:    OutcomeSuccessRebootRequired,
		5:    OutcomeBlockedRebootPending, // reboot first, do not re-run
		500:  OutcomeNoUpdates,
		3:    OutcomeNotSupported,
		7:    OutcomeNotSupported,
		6:    OutcomeRetryLater,
		3003: OutcomeRetryLater,
		3004: OutcomeRetryLater,
		3005: OutcomeRetryLater,
		1000: OutcomeFailed,
		1001: OutcomeFailed,
		1002: OutcomeFailed,
		501:  OutcomeFailed,
		502:  OutcomeFailed,
		503:  OutcomeFailed,
	},
}

// dellUpdateTypes maps the policy categories to DCU's -updateType values. The
// order is fixed so the argument is stable.
var dellUpdateTypes = []struct{ category, flag string }{
	{CategoryBIOS, "bios"},
	{CategoryFirmware, "firmware"},
	{CategoryDriver, "driver"},
	{CategoryApplication, "application"},
}

// dellBlockedIDPattern rejects a blocked id that is not a Dell release id.
var dellBlockedIDPattern = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`) })

// dellScanLine reads one /scan result line (captured, W10):
// "<ID>: <title> - <Type> -- <Urgency> -- <code>".
var dellScanLine = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?i)^([A-Z0-9]{5}):\s+(.+)\s+-\s+(bios|firmware|driver|application)\s+--\s+[^-]*--\s*\S*\s*$`)
})

// dellSelectedLine reads one /applyUpdates selection line (captured, W10):
// "[<n>] <ID>, <title>, <version>". The title may itself hold commas; the
// version is the last field.
var dellSelectedLine = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`^\[\d+\]\s+([A-Za-z0-9]{5}),\s+(.+),\s+([^,]+?)\s*$`)
})

// dellSummaryLine is /applyUpdates' result (captured, W10):
// "<n> of <m> update(s) successfully installed.".
var dellSummaryLine = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`^(\d+) of (\d+) update\(s\) successfully installed\.?\s*$`)
})

// dellFailedLine is /applyUpdates' failure summary (captured 2026-12-19, exit
// 1, a BIOS package skipped for a BIOS password): "<n> of <m> update(s) failed
// to install.", followed by the failed updates as selection lines.
var dellFailedLine = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`^(\d+) of (\d+) update\(s\) failed to install\.?\s*$`)
})

// dellHost is how the lane looks at the machine. Every reader is a stat or a
// file read: the availability gate must not spawn a process.
type dellHost struct {
	programFiles          func() []string
	exists                func(path string) bool
	fileVersion           func(path string) (string, error)
	dotnetDesktopVersions func() []string
	// registry reads the tool's schedule mode (dell_schedule.go). Nil refuses.
	registry regReader
	// installers finds and ends Dell's update package processes for the hang
	// watch (dell_installers.go). Nil watches nothing.
	installers installerProbe
}

type dellLane struct {
	host  dellHost
	gate  *ToolGate
	allow LaneAllowlist
	// hangTicks drives the hang watch; nil is a ticker every
	// installerHangPoll. Each tick carries the time of the look.
	hangTicks func() (<-chan time.Time, func())
}

func newDellLane(host dellHost) *dellLane {
	l := &dellLane{host: host}
	l.allow, _ = laneAllowlist(LaneDell)
	l.gate = NewToolGate("dell-command-update", l.detect)
	return l
}

func (l *dellLane) ID() string           { return LaneDell }
func (l *dellLane) Gate() *ToolGate      { return l.gate }
func (l *dellLane) Allow() LaneAllowlist { return l.allow }
func (l *dellLane) Range() VersionRange  { return dellRange }

// SkippedForNoReboot is every category (decision 2026-12-20, #14673): Dell
// Command | Update restarts the device by itself after an install that needs
// one when nobody is signed in, even when started with -reboot=disable, so no
// Dell run starts without a restart Breeze controls. Pinned to the shared list
// by restart_control_contract_test.go.
func (l *dellLane) SkippedForNoReboot() []string {
	return []string{CategoryBIOS, CategoryFirmware, CategoryDriver, CategoryApplication}
}

// ToolVersion re-reads dcu-cli.exe's PE version.
func (l *dellLane) ToolVersion(path string) (string, error) { return l.host.fileVersion(path) }

// FlashesOutsideFilter is true: Dell documents that dock firmware ignores
// -updateType, so even a driver-only run may write firmware.
func (l *dellLane) FlashesOutsideFilter() bool { return true }

// installsOutsideTool is true: dcu-cli hands each package to Dell's service,
// which runs it (process tree, lab 2026-12-19). dcu-cli exiting, or being
// killed, does not prove no package is still writing.
func (l *dellLane) installsOutsideTool() bool { return true }

// toolPath finds dcu-cli.exe under both Program Files directories, 64-bit
// first, by file stat alone: it never opens or starts the tool.
func (l *dellLane) toolPath() (string, bool) {
	for _, base := range l.host.programFiles() {
		if base == "" {
			continue
		}
		path := strings.TrimRight(base, `\`) + `\Dell\CommandUpdate\dcu-cli.exe`
		if l.host.exists(path) {
			return path, true
		}
	}
	return "", false
}

// detect reports the tool found by toolPath with its PE version, read from the
// file's version resource without running it. An unreadable version is
// reported as "", which is never in range.
func (l *dellLane) detect() ToolState {
	path, ok := l.toolPath()
	if !ok {
		return ToolState{}
	}
	version, err := l.host.fileVersion(path)
	if err != nil {
		log.Debug("dcu-cli.exe version unreadable", "path", path, "error", err.Error())
		version = ""
	}
	return ToolState{Present: true, Path: path, Version: version}
}

func (l *dellLane) Filter(cats []string, blocked []string) (FilterPlan, error) {
	want := map[string]bool{}
	for _, c := range cats {
		if !IsCategory(c) {
			return FilterPlan{}, runErr("invalid_filter", fmt.Errorf("unknown category %q", c))
		}
		want[c] = true
	}
	var ordered []string
	for _, t := range dellUpdateTypes {
		if want[t.category] {
			ordered = append(ordered, t.category)
		}
	}
	for _, id := range blocked {
		if !dellBlockedIDPattern().MatchString(id) {
			return FilterPlan{}, runErr("invalid_blocked_id", fmt.Errorf("blocked id %q is not a Dell release id", id))
		}
	}
	if len(blocked) > 0 {
		// W10: -localblockedswb is a /configure option, so /applyUpdates cannot
		// take it, and blocking one release id made DCU offer another package
		// for the same component. Refuse rather than install what was blocked.
		return FilterPlan{}, runErr("blocked_ids_unsupported", fmt.Errorf("dell lane cannot honour %d blocked update id(s)", len(blocked)))
	}
	return FilterPlan{Categories: ordered}, nil
}

func (l *dellLane) updateTypeArg(plan FilterPlan) string {
	types := make([]string, 0, len(plan.Categories))
	for _, t := range dellUpdateTypes {
		for _, c := range plan.Categories {
			if c == t.category {
				types = append(types, t.flag)
			}
		}
	}
	return "-updateType=" + strings.Join(types, ",")
}

// argv is the /applyUpdates invocation. Reboot is always disabled: Breeze owns
// the reboot. BitLocker suspension is Dell's own, per its documentation. No
// -silent (it hides the stdout the lane reads) and no path (see the top).
func (l *dellLane) argv(plan FilterPlan) []string {
	return []string{"/applyUpdates", "-reboot=disable", "-autoSuspendBitLocker=enable", l.updateTypeArg(plan)}
}

// scanArgv is a read-only /scan with the same filter. Its only use is to label
// each update's type, which /applyUpdates' output does not carry.
func (l *dellLane) scanArgv(plan FilterPlan) []string {
	return []string{"/scan", l.updateTypeArg(plan)}
}

func (l *dellLane) Apply(ctx context.Context, tool ToolState, plan FilterPlan, ex Exec) (RunResult, error) {
	res := RunResult{Lane: LaneDell, Takeover: TakeoverNotAttempted}
	major, err := versionMajor(tool.Version)
	table, ok := dellExitCodes[major]
	if err != nil || !ok {
		res.Outcome, res.ErrorCode = OutcomeFailed, strPtr("unknown_tool_major")
		return res, runErr("unknown_tool_major", fmt.Errorf("no exit table for dcu %q", tool.Version))
	}
	// The scan only labels items. Its failure costs the item list, never the run.
	var types map[string]string
	if scan, err := ex.Run(ctx, ExecSpec{Path: tool.Path, Args: l.scanArgv(plan), StdoutFile: dellOutFile(plan, dellScanOut), ReadOnly: true}); err != nil {
		if ctx.Err() != nil {
			return res, err
		}
	} else if scan.ExitCode == 0 && !scan.StdoutTruncated {
		types = parseDellScan(scan.Stdout)
	}
	outPath := dellOutFile(plan, dellApplyOut)
	stopWatch := l.watchInstallers(ctx, outPath, types)
	out, err := ex.Run(ctx, ExecSpec{Path: tool.Path, Args: l.argv(plan), StdoutFile: outPath})
	hung := stopWatch()
	if err != nil {
		return res, err
	}
	return applyHung(dellResult(res, table, out, types), hung), nil
}

func dellOutFile(plan FilterPlan, name string) string {
	if plan.WorkDir == "" {
		return ""
	}
	return filepath.Join(plan.WorkDir, name)
}

// ReadFinishedRun reads the result of an /applyUpdates run that outlived the
// agent and has since exited, from the stdout file it left (#14541). The path
// is rebuilt from the store, never taken from the marker. The exit code comes
// from the tool's own last line; output without it was cut short and is not
// read.
func (l *dellLane) ReadFinishedRun(store Store, m Marker) (RunResult, bool) {
	dir, err := store.Dir(workDir)
	if err != nil {
		return RunResult{}, false
	}
	applyPath := filepath.Join(dir, dellApplyOut)
	if filepath.Clean(m.ToolOutput) != applyPath {
		return RunResult{}, false
	}
	major, err := versionMajor(m.ToolVersion)
	table, known := dellExitCodes[major]
	if err != nil || !known {
		return RunResult{}, false
	}
	out, truncated, err := readBounded(applyPath, defaultStdoutLimit)
	if err != nil {
		return RunResult{}, false
	}
	code, ok := dellReturnCode(out)
	if !ok {
		return RunResult{}, false
	}
	var types map[string]string
	if scan, scanCut, err := readBounded(filepath.Join(dir, dellScanOut), defaultStdoutLimit); err == nil && !scanCut {
		if scanCode, ok := dellReturnCode(scan); ok && scanCode == 0 {
			types = parseDellScan(scan)
		}
	}
	res := RunResult{Lane: LaneDell, Takeover: TakeoverNotAttempted}
	return dellResult(res, table, ExecResult{ExitCode: code, Stdout: out, StdoutTruncated: truncated}, types), true
}

// dellReturnCode reads the last "return code" line.
func dellReturnCode(out []byte) (int64, bool) {
	var code int64
	found := false
	for _, line := range dellLines(out) {
		if m := dellReturnCodeLine().FindStringSubmatch(line); m != nil {
			if n, err := strconv.ParseInt(m[1], 10, 64); err == nil {
				code, found = n, true
			}
		}
	}
	return code, found
}

// dellResult maps one /applyUpdates run to a result. Exit 1 is read from the
// summary lines first (#14541): DCU returns 1 both for "installed, a restart is
// needed" and for "1 of 1 update(s) failed to install.". Every update failed is
// failed with no restart, some failed is partial, none failed is
// success_reboot_required. An exit 1 whose summary cannot be read keeps the
// restart: DCU suspends BitLocker for a BIOS package and only a restart resumes
// it, so losing a restart that is owed is the worse error.
func dellResult(res RunResult, table map[int64]Outcome, out ExecResult, types map[string]string) RunResult {
	res.RawExitCode = int64Ptr(out.ExitCode)
	outcome, mapped := table[out.ExitCode]
	if !mapped {
		outcome = OutcomeFailed
		res.ErrorCode = strPtr("unmapped_exit_code")
	}
	res.RebootRequired = out.ExitCode == 1 || out.ExitCode == 5

	rep := readDellApply(out.Stdout)
	if out.StdoutTruncated {
		// A cut report may have lost the very line that decides exit 1.
		rep = dellApplyReport{installed: -1, failed: -1, total: -1, conflict: true}
	}
	// Exit 0 or 1 with something failed is never success (#14541).
	if out.ExitCode == 0 || out.ExitCode == 1 {
		switch {
		case rep.countsKnown() && rep.total > 0 && rep.failed == rep.total:
			outcome, res.RebootRequired = OutcomeFailed, false
			res.ErrorCode = new("updates_failed")
		case rep.countsKnown() && rep.failed > 0:
			outcome = OutcomePartial
		case !rep.countsKnown() && rep.reportsAFailure():
			// The count lines contradict each other but one says something
			// failed: partial, and an exit 1 keeps its restart.
			outcome = OutcomePartial
		}
	}
	res.Outcome = outcome

	items, ok := rep.items(types)
	if !ok || (out.ExitCode == 1 && !rep.countsKnown()) {
		if res.ErrorCode == nil && outcome != OutcomeNoUpdates {
			res.ErrorCode = strPtr("report_unavailable")
		}
		items = nil
	}
	res.Items = items
	return res
}

// dellLines splits bounded tool output into trimmed lines.
func dellLines(out []byte) []string {
	var lines []string
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		lines = append(lines, strings.TrimRight(sc.Text(), "\r "))
	}
	return lines
}

// parseDellScan maps release id to category from /scan output. Types outside
// the four categories (Utility, Other) are left out.
func parseDellScan(out []byte) map[string]string {
	types := map[string]string{}
	for _, line := range dellLines(out) {
		if m := dellScanLine().FindStringSubmatch(line); m != nil {
			types[strings.ToUpper(m[1])] = strings.ToLower(m[3])
		}
	}
	return types
}

// dellApplyReport is what /applyUpdates' stdout says. Every byte is untrusted;
// a count it does not state is -1.
type dellApplyReport struct {
	selected []dellSelected
	// installed and total come from the success line, failed and total from the
	// failure line; total must agree when both are present.
	installed, failed, total int
	// failedIDs are the updates listed after the failure line.
	failedIDs map[string]bool
	// conflict is set when the lines contradict each other.
	conflict bool
}

type dellSelected struct{ id, title, version string }

// countsKnown reports whether the run's installed and failed counts are both
// stated or implied by a summary line.
func (r dellApplyReport) countsKnown() bool {
	return !r.conflict && r.total >= 0 && r.installed >= 0 && r.failed >= 0 && r.installed+r.failed == r.total
}

// reportsAFailure reports a count line that says an update failed.
func (r dellApplyReport) reportsAFailure() bool {
	return r.failed > 0 || (r.installed >= 0 && r.total >= 0 && r.installed < r.total)
}

func readDellApply(out []byte) dellApplyReport {
	rep := dellApplyReport{installed: -1, failed: -1, total: -1, failedIDs: map[string]bool{}}
	setTotal := func(m int) {
		if rep.total >= 0 && rep.total != m {
			rep.conflict = true
		}
		rep.total = m
	}
	inFailedList := false
	for _, line := range dellLines(out) {
		if m := dellSelectedLine().FindStringSubmatch(line); m != nil {
			if inFailedList {
				rep.failedIDs[strings.ToUpper(m[1])] = true
			} else {
				rep.selected = append(rep.selected, dellSelected{strings.ToUpper(m[1]), m[2], m[3]})
			}
			continue
		}
		inFailedList = false
		if m := dellSummaryLine().FindStringSubmatch(line); m != nil {
			rep.installed, _ = strconv.Atoi(m[1])
			n, _ := strconv.Atoi(m[2])
			setTotal(n)
			continue
		}
		if m := dellFailedLine().FindStringSubmatch(line); m != nil {
			rep.failed, _ = strconv.Atoi(m[1])
			n, _ := strconv.Atoi(m[2])
			setTotal(n)
			inFailedList = true
		}
	}
	// One line implies the other count.
	switch {
	case rep.total < 0:
	case rep.installed < 0 && rep.failed >= 0:
		rep.installed = rep.total - rep.failed
	case rep.failed < 0 && rep.installed >= 0 && rep.installed <= rep.total:
		// "k of m successfully installed" alone: the rest failed.
		rep.failed = rep.total - rep.installed
	}
	if rep.installed > rep.total || rep.failed > rep.total {
		rep.conflict = true
	}
	return rep
}

// items claims the per-update results only when the whole run is accounted
// for: every selected update has a type from the scan, the counts add up to the
// selection, and each failed update is named and was selected. Otherwise ok is
// false and the caller reports report_unavailable. Output with no selection (no
// updates) is ok with no items.
func (r dellApplyReport) items(types map[string]string) (items []Item, ok bool) {
	if len(r.selected) == 0 {
		return nil, r.total <= 0 && !r.conflict
	}
	if !r.countsKnown() || r.total != len(r.selected) || len(r.failedIDs) != r.failed {
		return nil, false
	}
	selected := map[string]bool{}
	for _, s := range r.selected {
		selected[s.id] = true
	}
	for id := range r.failedIDs {
		if !selected[id] {
			return nil, false
		}
	}
	items = make([]Item, 0, min(len(r.selected), maxItems))
	for _, s := range r.selected {
		category, known := types[s.id]
		if !known {
			return nil, false
		}
		if len(items) < maxItems {
			result := ItemInstalled
			if r.failedIDs[s.id] {
				result = ItemFailed
			}
			items = append(items, Item{
				Title:    sanitizeToolText(s.title, maxItemTitle),
				Category: category,
				Version:  sanitizeToolText(s.version, maxVersionLen),
				Result:   result,
			})
		}
	}
	return items, true
}

// InstallArgs runs the Dell Update Package silently with a log.
func (l *dellLane) InstallArgs(installer, logPath string) []string {
	return []string{"/s", "/l=" + logPath}
}

// Prerequisite knows one name: the .NET Desktop Runtime DCU 5.x needs.
func (l *dellLane) Prerequisite(name string) (PrerequisiteHandler, bool) {
	if name != dotnetDesktopRuntime {
		return PrerequisiteHandler{}, false
	}
	allow, ok := prerequisiteAllowlist(LaneDell, name)
	if !ok {
		return PrerequisiteHandler{}, false
	}
	return PrerequisiteHandler{
		Allow: allow,
		Installed: func() string {
			best := ""
			for _, v := range l.host.dotnetDesktopVersions() {
				if _, err := parseVersion(v); err != nil {
					continue
				}
				if best == "" || versionAtLeast(v, best) {
					best = v
				}
			}
			return best
		},
		InstallArgs: func(installer, logPath string) []string {
			return []string{"/install", "/quiet", "/norestart", "/log", logPath}
		},
	}, true
}
