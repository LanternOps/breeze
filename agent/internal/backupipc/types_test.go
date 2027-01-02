package backupipc

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
)

func TestBackupCommandRequestRoundTrip(t *testing.T) {
	req := BackupCommandRequest{
		CommandID:   "cmd-123",
		CommandType: "backup_run",
		Payload:     json.RawMessage(`{"paths":["/data"]}`),
		TimeoutMs:   60000,
	}
	data, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var decoded BackupCommandRequest
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.CommandID != req.CommandID {
		t.Errorf("got %s, want %s", decoded.CommandID, req.CommandID)
	}
	if decoded.CommandType != req.CommandType {
		t.Errorf("got %s, want %s", decoded.CommandType, req.CommandType)
	}
}

func TestBackupCommandResultRoundTrip(t *testing.T) {
	res := BackupCommandResult{
		CommandID:  "cmd-123",
		Success:    true,
		Stdout:     `{"status":"completed"}`,
		DurationMs: 5000,
	}
	data, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	var decoded BackupCommandResult
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.Success {
		t.Error("expected success=true")
	}
}

func TestBackupProgressRoundTrip(t *testing.T) {
	p := BackupProgress{CommandID: "cmd-1", Phase: "upload", Current: 50, Total: 100, Message: "uploading"}
	data, _ := json.Marshal(p)
	var decoded BackupProgress
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Current != 50 || decoded.Total != 100 {
		t.Errorf("got %d/%d, want 50/100", decoded.Current, decoded.Total)
	}
}

// #3006: the snapshot ID must survive the IPC hop under the exact JSON key the
// server's backupProgressPayloadSchema validates ("snapshotId"), and must be
// omitted entirely — not sent as "" — when no snapshot exists yet, so the
// server can distinguish "no ID yet" from "empty ID".
func TestBackupProgressSnapshotIDRoundTrip(t *testing.T) {
	p := BackupProgress{CommandID: "cmd-1", Phase: "uploading", SnapshotID: "snapshot-20260801T101500Z-a1b2c3d4"}
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"snapshotId":"snapshot-20260801T101500Z-a1b2c3d4"`) {
		t.Fatalf("snapshot ID missing or misnamed on the wire: %s", data)
	}

	var decoded BackupProgress
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.SnapshotID != p.SnapshotID {
		t.Errorf("got snapshotId %q, want %q", decoded.SnapshotID, p.SnapshotID)
	}

	empty, err := json.Marshal(BackupProgress{CommandID: "cmd-1", Phase: "uploading"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(empty), "snapshotId") {
		t.Fatalf("pre-snapshot progress must omit snapshotId entirely: %s", empty)
	}
}

func TestConstants(t *testing.T) {
	if TypeBackupCommand != "backup_command" {
		t.Error("unexpected constant value")
	}
	if HelperRoleBackup != "backup" {
		t.Error("unexpected role value")
	}
}

func TestBackupCapabilitiesRoundTrip(t *testing.T) {
	caps := BackupCapabilities{
		SupportsVSS:         true,
		SupportsMSSQL:       true,
		SupportsHyperV:      false,
		SupportsSystemState: true,
		Providers:           []string{"local", "s3"},
	}
	data, err := json.Marshal(caps)
	if err != nil {
		t.Fatal(err)
	}
	var decoded BackupCapabilities
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.SupportsVSS {
		t.Error("expected supportsVss=true")
	}
	if len(decoded.Providers) != 2 {
		t.Errorf("expected 2 providers, got %d", len(decoded.Providers))
	}
}

// #6598: the helper's verify/test-restore budget must expire before the
// agent's forward wait, with room to unwind, or the partial counts are lost.
func TestVerifyRunBudgetStaysUnderCommandTimeout(t *testing.T) {
	if VerifyCommandTimeout != 2*time.Hour {
		t.Fatalf("verify command timeout = %v, want the API's 2h base budget (BACKUP_VERIFY_BASE_BUDGET_MS)", VerifyCommandTimeout)
	}
	if VerifyMaxCommandTimeout != 12*time.Hour {
		t.Fatalf("verify max command timeout = %v, want the API's 12h ceiling (BACKUP_VERIFY_MAX_BUDGET_MS)", VerifyMaxCommandTimeout)
	}
	if VerifyRunMargin != 10*time.Minute {
		t.Fatalf("verify run margin = %v, want 10m", VerifyRunMargin)
	}
	if VerifyRunBudget != VerifyCommandTimeout-VerifyRunMargin {
		t.Fatalf("run budget %v must be the base command timeout minus the margin", VerifyRunBudget)
	}
	if VerifyRunBudget <= 0 || VerifyRunBudget >= VerifyCommandTimeout {
		t.Fatalf("run budget %v must be positive and shorter than the command timeout %v", VerifyRunBudget, VerifyCommandTimeout)
	}
	if VerifyCommandTimeout-VerifyRunBudget < 5*time.Minute {
		t.Fatalf("keep >=5m between run budget %v and command timeout %v for unwind + cleanup + IPC", VerifyRunBudget, VerifyCommandTimeout)
	}
}

func TestBackupStopDrainStaysUnderForwardTimeout(t *testing.T) {
	if BackupStopDrainTimeout >= BackupStopForwardTimeout {
		t.Fatalf("drain %v must be shorter than forward %v or a drained stop times out at the agent", BackupStopDrainTimeout, BackupStopForwardTimeout)
	}
	if BackupStopForwardTimeout-BackupStopDrainTimeout < 5*time.Second {
		t.Fatalf("keep >=5s of IPC slack between drain %v and forward %v", BackupStopDrainTimeout, BackupStopForwardTimeout)
	}
}

// #6664: the rebuild budget must not fall back to the old fixed 4 h, must
// leave the helper room to unwind and report before the agent stops
// waiting, and the agent must stop waiting before the server's 24 h reaper.
func TestBareMetalRebuildBudgetStaysUnderForwardTimeout(t *testing.T) {
	if BareMetalRebuildRunBudget <= 4*time.Hour {
		t.Fatalf("run budget %v must be well above the old fixed 4h", BareMetalRebuildRunBudget)
	}
	if BareMetalRebuildForwardTimeout-BareMetalRebuildRunBudget < 5*time.Minute {
		t.Fatalf("keep >=5m between run budget %v and forward timeout %v for unwind + progress post + IPC", BareMetalRebuildRunBudget, BareMetalRebuildForwardTimeout)
	}
	if BareMetalRebuildForwardTimeout >= 24*time.Hour {
		t.Fatalf("forward timeout %v must stay under the API's 24h whole-machine restore reaper", BareMetalRebuildForwardTimeout)
	}
}

// The agent's forward wait for verify/test restore is the command payload's
// timeBudgetSeconds clamped exactly as the API clamps it: [2h, 12h], and an
// absent or invalid value is the 2h base (an API that predates the field).
func TestClampVerifyCommandTimeout(t *testing.T) {
	cases := []struct {
		name    string
		seconds float64
		want    time.Duration
	}{
		{"zero", 0, VerifyCommandTimeout},
		{"negative", -60, VerifyCommandTimeout},
		{"NaN", math.NaN(), VerifyCommandTimeout},
		{"+Inf", math.Inf(1), VerifyCommandTimeout},
		{"below floor", 60, VerifyCommandTimeout},
		{"scaled", 395 * 60, 395 * time.Minute},
		{"fractional", 7200.5, 7200*time.Second + 500*time.Millisecond},
		{"above cap", 48 * 3600, VerifyMaxCommandTimeout},
		{"huge", 1e300, VerifyMaxCommandTimeout},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClampVerifyCommandTimeout(tc.seconds); got != tc.want {
				t.Fatalf("ClampVerifyCommandTimeout(%v) = %v, want %v", tc.seconds, got, tc.want)
			}
		})
	}
}

func TestSeedStopGrace(t *testing.T) {
	for _, tc := range []struct {
		name, command, payload string
		want                   time.Duration
	}{
		{"ordinary", CommandBackupRun, `{}`, 0},
		{"null", CommandBackupRun, `{"seed":null}`, 0},
		{"invalid", CommandBackupRun, `{"seed":`, 0},
		{"another workload", CommandMSSQLBackup, `{"seed":{}}`, 0},
		{"first seed", CommandBackupRun, `{"seed":{"seriesId":null,"stopPublishSeconds":60}}`, time.Minute},
		{"lower bound", CommandBackupRun, `{"seed":{}}`, time.Second},
		{"upper bound", CommandBackupRun, `{"seed":{"stopPublishSeconds":901}}`, 15 * time.Minute},
		{"auto slice", CommandBackupRun, `{"seed":{"autoSlice":true,"stopPublishSeconds":900}}`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := BackupCommandRequest{CommandType: tc.command, Payload: []byte(tc.payload)}
			if got := req.SeedStopGrace(); got != tc.want {
				t.Fatalf("stop grace = %v, want %v", got, tc.want)
			}
		})
	}
}
