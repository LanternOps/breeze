package patching

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

// What a Windows Update search proves. The search itself is COM, in windows.go;
// how its result counts is decided here, where it is tested on any OS.
//
// An empty pending list is the server's proof that the machine is up to date,
// and a complete installed listing its proof that an update is gone. So a
// search counts only when WUA itself says that it succeeded.

// The OperationResultCode values of a finished search. windows.go has the same
// numbers for the result of an install, where 3 is a success.
const (
	wuaSearchSucceeded           = 2
	wuaSearchSucceededWithErrors = 3 // WUA: "the results are potentially incomplete"
	wuaSearchFailed              = 4
	wuaSearchAborted             = 5
)

// wuaMaxNamedCodes is how many different error codes a message names.
const wuaMaxNamedCodes = 3

const wuaCheckService = "check that the device can reach its update service"

// wuaSearchEnd is what a finished search (ISearchResult) says about itself.
type wuaSearchEnd struct {
	code    int   // ResultCode
	codeErr error // ResultCode could not be read
	// warnings are the HRESULTs of Warnings, empty after a clean search.
	warnings []int
}

// readWUASearchEnd reads the end of a search through its property reader. The
// warnings only explain a search that did not succeed, so they are not read
// otherwise.
func readWUASearchEnd(readInt func(property string) (int, error), warnings func() []int) wuaSearchEnd {
	code, err := readInt("ResultCode")
	end := wuaSearchEnd{code: code, codeErr: err}
	if err != nil || code != wuaSearchSucceeded {
		end.warnings = warnings()
	}
	return end
}

// failed returns an error when WUA says that the search failed or was aborted.
// Its list then says nothing about the machine.
func (e wuaSearchEnd) failed() error {
	if e.codeErr != nil || (e.code != wuaSearchFailed && e.code != wuaSearchAborted) {
		return nil
	}
	return fmt.Errorf("the Windows Update search did not complete (result code %d%s): %s", e.code, e.warningCodes(), wuaCheckService)
}

// problem returns why the list of the search may not be the whole one, or ""
// when WUA confirmed that it is.
func (e wuaSearchEnd) problem() string {
	switch {
	case e.codeErr != nil:
		return fmt.Sprintf("Windows Update did not say how its search ended (%v), so updates may be missing: %s", e.codeErr, wuaCheckService)
	case e.code == wuaSearchSucceeded:
		return ""
	case e.code == wuaSearchSucceededWithErrors:
		return fmt.Sprintf("Windows Update finished its search with errors (result code %d%s), so updates may be missing: %s", e.code, e.warningCodes(), wuaCheckService)
	default:
		return fmt.Sprintf("Windows Update did not confirm its search (result code %d%s), so updates may be missing: %s", e.code, e.warningCodes(), wuaCheckService)
	}
}

// warningCodes is ", 0x8024402C, ..." with every code once, or "".
func (e wuaSearchEnd) warningCodes() string {
	var codes []string
	for _, hresult := range e.warnings {
		// The same HRESULT can arrive as a signed or an unsigned 32-bit value.
		code := fmt.Sprintf(", 0x%08X", uint32(hresult))
		if uint32(hresult) == 0 || slices.Contains(codes, code) {
			continue
		}
		if codes = append(codes, code); len(codes) == wuaMaxNamedCodes {
			break
		}
	}
	return strings.Join(codes, "")
}

// wuaSearchResult is one search as the provider read it.
type wuaSearchResult struct {
	// patches leaves out what the provider never reports (optional updates,
	// excluded drivers, feature releases the ring blocks). That is a choice, not
	// a gap in the list.
	patches []AvailablePatch
	// unreadable counts the updates that WUA returned and the agent could not
	// read, and that patches is therefore missing.
	unreadable int
	end        wuaSearchEnd
}

// problem returns why patches may not be the whole list, or "".
func (r wuaSearchResult) problem() string {
	var problems []string
	if p := r.end.problem(); p != "" {
		problems = append(problems, p)
	}
	switch {
	case r.unreadable == 1:
		problems = append(problems, "1 update that Windows Update returned could not be read and is missing from the list")
	case r.unreadable > 1:
		problems = append(problems, fmt.Sprintf("%d updates that Windows Update returned could not be read and are missing from the list", r.unreadable))
	}
	return strings.Join(problems, "; ")
}

// pending is the result of the scan for updates to install. One failing update
// service (result code 3) is common, so the updates that the others offered are
// returned all the same, with a *ScanDegradedError.
func (r wuaSearchResult) pending() ([]AvailablePatch, error) {
	if err := r.end.failed(); err != nil {
		return nil, err
	}
	if problem := r.problem(); problem != "" {
		return r.patches, &ScanDegradedError{Err: errors.New(problem)}
	}
	return r.patches, nil
}

// installed is the installed inventory, and why it may not be the whole one, or
// "". Such a list is reported as not complete, never as a failure
// (CompleteInstalledLister).
func (r wuaSearchResult) installed() (list []AvailablePatch, problem string, _ error) {
	if err := r.end.failed(); err != nil {
		return nil, "", err
	}
	return r.patches, r.problem(), nil
}
