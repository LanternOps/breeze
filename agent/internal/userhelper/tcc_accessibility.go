package userhelper

import (
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// When the TCC loop asks macOS for Accessibility (#15070).
//
// macOS shows one permission dialog of a process at a time. A request made
// while another is open is dropped, and the caller cannot tell. So the
// request keeps its distance from the Screen Recording one, and is repeated
// while the permission is missing. The repeats are bounded per user, in a
// marker file, because a respawning helper must not storm the person
// (#4194, #4327).
const (
	// accessibilityAfterScreenRecording is the distance from the last Screen
	// Recording request. Shorter than tccFastCheckInterval, so the loop's
	// second check may ask.
	accessibilityAfterScreenRecording = 90 * time.Second
	// The first accessibilityBurstWindow gets up to accessibilityBurstTries
	// requests, at least accessibilityRetryGap apart (every fifth fast check).
	accessibilityBurstWindow = 30 * time.Minute
	accessibilityBurstTries  = 3
	accessibilityRetryGap    = 9 * time.Minute
	// accessibilityRequestInterval is the minimum gap after that.
	accessibilityRequestInterval = 24 * time.Hour
)

// accessibilityPrompted turns the Accessibility request off for the rest of
// this process: it restarted itself for a stale denial (#11292), or it asked
// and could not record that it did.
var (
	accessibilityPrompted   bool
	accessibilityPromptedMu sync.Mutex
)

// markAccessibilityPrompted makes this process treat the Accessibility
// prompt as already shown, so no later check in it raises one.
func markAccessibilityPrompted() {
	accessibilityPromptedMu.Lock()
	accessibilityPrompted = true
	accessibilityPromptedMu.Unlock()
}

func accessibilityPromptDone() bool {
	accessibilityPromptedMu.Lock()
	defer accessibilityPromptedMu.Unlock()
	return accessibilityPrompted
}

// accessibilityRequestDue decides from the requests on record, oldest first.
func accessibilityRequestDue(asked []time.Time, now time.Time) bool {
	if len(asked) == 0 {
		return true
	}
	since := now.Sub(asked[len(asked)-1])
	if len(asked) < accessibilityBurstTries && now.Sub(asked[0]) < accessibilityBurstWindow {
		return since >= accessibilityRetryGap
	}
	return since >= accessibilityRequestInterval
}

// accessibilityRepeatDue reports whether maybeRequestAccessibility would now
// repeat a request on record.
func accessibilityRepeatDue(markerPath string, screenRecordingAsked, now time.Time) bool {
	if accessibilityPromptDone() || now.Sub(screenRecordingAsked) < accessibilityAfterScreenRecording {
		return false
	}
	asked, err := readRequestMarker(markerPath, now)
	return err == nil && len(asked) > 0 && accessibilityRequestDue(asked, now)
}

// maybeRequestAccessibility asks macOS for Accessibility when it can show the
// dialog and the limits allow it. The caller has just read it as missing.
// screenRecordingAsked is the last Screen Recording request (zero: none
// known).
func maybeRequestAccessibility(markerPath string, screenRecordingAsked, now time.Time) {
	if accessibilityPromptDone() {
		return
	}
	if !screenRecordingAsked.IsZero() && now.Sub(screenRecordingAsked) < accessibilityAfterScreenRecording {
		log.Debug("Accessibility is missing; waiting for the Screen Recording dialog before asking")
		return
	}
	asked, err := readRequestMarker(markerPath, now)
	if err == nil {
		if !accessibilityRequestDue(asked, now) {
			return
		}
		asked = append(asked, now)
		asked = asked[max(len(asked)-accessibilityBurstTries, 0):]
		// Before asking: a helper that dies in between has used its turn.
		err = writeRequestMarker(markerPath, asked)
	}
	if err != nil {
		log.Warn("Accessibility requests cannot be recorded; asking once in this process",
			"path", markerPath, "error", err.Error())
		markAccessibilityPrompted()
	}
	granted := requestAccessibilityFn()
	log.Info("Accessibility permission request", "alreadyGranted", granted, "recentRequests", len(asked))
}

// accessibilityDenialIsStale reports whether the TCC database holds a valid
// Accessibility grant that this process does not see yet (tcc_restart.go). A
// dialog cannot help there.
func accessibilityDenialIsStale(d *tccdiag.Diagnosis) bool {
	return d != nil && slices.ContainsFunc(d.Services, func(s tccdiag.ServiceDiagnosis) bool {
		return s.Service == tccdiag.ServiceAccessibility && s.Verdict == tccdiag.VerdictUnexplained
	})
}

// readRequestMarker reads a marker of RFC 3339 times, one a line. No file is
// no request. Lines that do not parse, and times after now (the clock was
// moved back), are dropped: neither may block the request for good.
func readRequestMarker(path string, now time.Time) ([]time.Time, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []time.Time
	for line := range strings.Lines(string(data)) {
		at, err := time.Parse(time.RFC3339, strings.TrimSpace(line))
		if err != nil || at.After(now) {
			log.Debug("ignoring an unusable time in a permission request marker", "path", path)
			continue
		}
		out = append(out, at)
	}
	return out, nil
}

func writeRequestMarker(path string, asked []time.Time) error {
	var b strings.Builder
	for _, at := range asked {
		b.WriteString(at.UTC().Format(time.RFC3339) + "\n")
	}
	return os.WriteFile(path, []byte(b.String()), 0600)
}
