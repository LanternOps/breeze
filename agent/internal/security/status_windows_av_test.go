package security

import (
	"errors"
	"strings"
	"testing"
)

// #14481: on a workstation with a third-party AV active and Microsoft Defender
// in passive mode, a Security Center query that timed out left Defender's own
// "real-time protection off" as the reported reading, and the antivirus
// not_protected check raised a Critical alert on a protected device. A
// Security Center answer that failed or listed no product is unknown unless
// Defender itself is the active antivirus.

const (
	// Reporter's device: SentinelOne on (266240), Defender registered off (393472).
	wscSentinelAndDefenderOff = `[{"displayName":"Sentinel Agent","productState":266240},{"displayName":"Windows Defender","productState":393472}]`
	wscDefenderOnlyOff        = `{"displayName":"Windows Defender","productState":393472}`
)

func defenderJSON(runningMode string, realTime bool) string {
	rt := "false"
	if realTime {
		rt = "true"
	}
	mode := ""
	if runningMode != "" {
		mode = `"AMRunningMode":"` + runningMode + `",`
	}
	return `{` + mode + `"AMServiceEnabled":true,"AntispywareEnabled":true,"AntivirusEnabled":true,"RealTimeProtectionEnabled":` + rt + `,"AntivirusSignatureVersion":"1.421.123.0"}`
}

func TestWindowsRealTimeProtectionWhenSecurityCenterIsUnknown(t *testing.T) {
	wscTimeout := errors.New("wsc query timed out")

	cases := []struct {
		name         string
		server       bool
		wscOut       string
		wscErr       error
		defenderJSON string
		defenderErr  error
		want         *bool
	}{
		// Security Center failed: only an active Defender may answer.
		{name: "WSC timed out, Defender EDR block mode off", wscErr: wscTimeout, defenderJSON: defenderJSON("EDR Block Mode", false), want: nil},
		{name: "WSC timed out, Defender passive mode off", wscErr: wscTimeout, defenderJSON: defenderJSON("Passive Mode", false), want: nil},
		{name: "WSC timed out, Defender SxS passive mode off", wscErr: wscTimeout, defenderJSON: defenderJSON("SxS Passive Mode", false), want: nil},
		{name: "WSC timed out, Defender running mode not reported, off", wscErr: wscTimeout, defenderJSON: defenderJSON("", false), want: nil},
		{name: "WSC timed out, Defender active off", wscErr: wscTimeout, defenderJSON: defenderJSON("Normal", false), want: new(false)},
		{name: "WSC timed out, Defender active on", wscErr: wscTimeout, defenderJSON: defenderJSON("Normal", true), want: new(true)},
		{name: "WSC timed out, Defender unavailable", wscErr: wscTimeout, defenderErr: errDefenderNotAvailable, want: nil},
		{name: "WSC and Defender both timed out", wscErr: wscTimeout, defenderErr: errDefenderStatusTimeout, want: nil},

		// Security Center answered with no product on a workstation.
		{name: "WSC empty, Defender passive off", wscOut: "\r\n", defenderJSON: defenderJSON("EDR Block Mode", false), want: nil},
		{name: "WSC null, Defender passive off", wscOut: "null", defenderJSON: defenderJSON("Passive Mode", false), want: nil},
		{name: "WSC empty array, Defender passive off", wscOut: "[]", defenderJSON: defenderJSON("Passive Mode", false), want: nil},
		{name: "WSC empty, Defender unavailable", wscOut: "", defenderErr: errDefenderNotAvailable, want: nil},
		{name: "WSC empty, Defender active off", wscOut: "", defenderJSON: defenderJSON("Normal", false), want: new(false)},
		{name: "WSC empty, Defender active on", wscOut: "", defenderJSON: defenderJSON("Normal", true), want: new(true)},

		// Security Center answered normally: unchanged.
		{name: "WSC third-party on, Defender passive off", wscOut: wscSentinelAndDefenderOff, defenderJSON: defenderJSON("EDR Block Mode", false), want: new(true)},
		{name: "WSC third-party on, Defender timed out", wscOut: wscSentinelAndDefenderOff, defenderErr: errDefenderStatusTimeout, want: new(true)},
		{name: "WSC Defender off, Defender active off", wscOut: wscDefenderOnlyOff, defenderJSON: defenderJSON("Normal", false), want: new(false)},
		{name: "WSC Defender off, Defender timed out", wscOut: wscDefenderOnlyOff, defenderErr: errDefenderStatusTimeout, want: new(false)},

		// Windows Server has no Security Center: Defender alone, unchanged.
		{name: "server, Defender on", server: true, defenderJSON: defenderJSON("Normal", true), want: new(true)},
		{name: "server, Defender off", server: true, defenderJSON: defenderJSON("Normal", false), want: new(false)},
		{name: "server, Defender passive off", server: true, defenderJSON: defenderJSON("Passive Mode", false), want: new(false)},
		{name: "server, Defender timed out", server: true, defenderErr: errDefenderStatusTimeout, want: nil},
		{name: "server, Defender unavailable", server: true, defenderErr: errDefenderNotAvailable, want: new(false)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			installFakeWSCHost(t, &fakeWSCHost{server: tc.server, queryOut: tc.wscOut, queryErr: tc.wscErr})
			products, wscErr := getWindowsSecurityCenterProductsFor("windows")

			defender, defErr := DefenderStatus{}, tc.defenderErr
			if defErr == nil {
				var err error
				if defender, err = parseDefenderStatus(tc.defenderJSON); err != nil {
					t.Fatalf("parse defender fixture: %v", err)
				}
			}

			status := SecurityStatus{Provider: "other"}
			var tally avTally
			applyWSCSource(&status, &tally, products, wscErr)
			applyDefenderSource(&status, &tally, defender, defErr)

			assertBoolPtr(t, tally.realTimeProtection(), tc.want)
		})
	}
}

func TestDefenderIsActiveAntivirus(t *testing.T) {
	for mode, want := range map[string]bool{
		"Normal":           true,
		" normal ":         true,
		"Normal Mode":      true,
		"Passive Mode":     false,
		"Passive":          false,
		"SxS Passive Mode": false,
		"EDR Block Mode":   false,
		"":                 false,
		"Not running":      false,
	} {
		if got := defenderIsActiveAntivirus(DefenderStatus{RunningMode: mode}); got != want {
			t.Errorf("defenderIsActiveAntivirus(%q) = %v, want %v", mode, got, want)
		}
	}
}

// A failed Security Center query and an empty product list are both
// collection warnings that leave Security Center unknown. Neither marks it
// available.
func TestApplyWSCSourceUnknownAnswers(t *testing.T) {
	timeout := errors.New("wsc query timed out")
	for _, tc := range []struct {
		name     string
		err      error
		wantErrs int
	}{
		{"timed out", timeout, 1},
		{"no products listed", errWSCNoProducts, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status := SecurityStatus{Provider: "other"}
			var tally avTally
			applyWSCSource(&status, &tally, nil, tc.err)
			if !tally.wscUnknown || len(tally.errs) != tc.wantErrs || status.WindowsSecurityCenterAvailable || status.Provider != "other" {
				t.Fatalf("tally = %+v, status = %+v", tally, status)
			}
		})
	}

	status := SecurityStatus{Provider: "other"}
	var tally avTally
	applyWSCSource(&status, &tally, nil, ErrNotSupported) // Windows Server
	if tally.wscUnknown || tally.failed || len(tally.errs) != 0 {
		t.Fatalf("Windows Server must not mark Security Center unknown: %+v", tally)
	}
}

// The per-tick Defender query must select AMRunningMode: without it every
// Defender reading looks not-active and a Security Center failure always
// reports unknown, even where Defender is the device's antivirus (#14481).
func TestDefenderStatusQuerySelectsRunningMode(t *testing.T) {
	if !strings.Contains(defenderStatusPS, "AMRunningMode") {
		t.Fatalf("defenderStatusPS does not select AMRunningMode: %s", defenderStatusPS)
	}
}
