package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/bmr"
)

func TestBMRRecoverCommandParsesFlags(t *testing.T) {
	origRunner := runBMRRecovery
	defer func() { runBMRRecovery = origRunner }()

	var gotCfg bmr.RecoveryConfig
	runBMRRecovery = func(ctx context.Context, cfg bmr.RecoveryConfig) (*bmr.RecoveryResult, error) {
		gotCfg = cfg
		if ctx == nil {
			t.Fatal("expected context to be provided")
		}
		return &bmr.RecoveryResult{Status: "completed"}, nil
	}

	cmd := newBMRRecoverCommand()
	cmd.SetArgs([]string{
		"--token", "brz_rec_test",
		"--server", "https://api.example.com",
		"--target-path", "/src/data=/dst/data",
	})

	if err := cmd.Execute(); err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if gotCfg.RecoveryToken != "brz_rec_test" {
		t.Fatalf("RecoveryToken = %q, want brz_rec_test", gotCfg.RecoveryToken)
	}
	if gotCfg.ServerURL != "https://api.example.com" {
		t.Fatalf("ServerURL = %q, want https://api.example.com", gotCfg.ServerURL)
	}
	if gotCfg.TargetPaths["/src/data"] != "/dst/data" {
		t.Fatalf("TargetPaths = %#v, want override", gotCfg.TargetPaths)
	}
}

func TestBMRRecoverCommandRejectsBadTargetPath(t *testing.T) {
	cmd := newBMRRecoverCommand()
	cmd.SetArgs([]string{
		"--token", "brz_rec_test",
		"--server", "https://api.example.com",
		"--target-path", "missing-separator",
	})

	if err := cmd.Execute(); err == nil {
		t.Fatal("expected Execute to fail for malformed target-path")
	}
}

// TestDefaultRecoveryContext_NotDoneUntilCancelled proves the seam behind
// the CLI's signal wiring (signal.NotifyContext bound to os.Interrupt and
// syscall.SIGTERM) returns a live context — not already done — and that
// its own cancel func genuinely cancels it. We never send a real signal to
// the test process; we only exercise the cancel func directly, which is
// exactly what signal.NotifyContext wires a delivered signal to internally.
func TestDefaultRecoveryContext_NotDoneUntilCancelled(t *testing.T) {
	ctx, cancel := defaultRecoveryContext()
	defer cancel()

	select {
	case <-ctx.Done():
		t.Fatal("expected a freshly constructed recovery context to not be done yet")
	default:
	}
	if ctx.Err() != nil {
		t.Fatalf("ctx.Err() = %v, want nil before cancellation", ctx.Err())
	}

	cancel()

	select {
	case <-ctx.Done():
	default:
		t.Fatal("expected ctx to be done after calling its cancel func")
	}
	if ctx.Err() == nil {
		t.Fatal("expected ctx.Err() to be non-nil after cancellation")
	}
}

// TestBMRRecoverCommand_InterruptedContextSurfacesClearError proves that
// when the recovery context is already cancelled (simulating a signal
// having fired), the CLI surfaces a clear "recovery interrupted by signal"
// error instead of whatever generic error runBMRRecovery happened to
// return (e.g. the raw context.Canceled bubbling up from an in-flight HTTP
// call) — regardless of what runBMRRecovery itself reports. This does not
// send a real OS signal; it overrides the injectable recoveryContext seam
// to return an already-cancelled context.
func TestBMRRecoverCommand_InterruptedContextSurfacesClearError(t *testing.T) {
	origRunner := runBMRRecovery
	origCtxFn := recoveryContext
	defer func() {
		runBMRRecovery = origRunner
		recoveryContext = origCtxFn
	}()

	recoveryContext = func() (context.Context, context.CancelFunc) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel() // simulate a signal having already fired before recovery finished
		return ctx, cancel
	}
	runBMRRecovery = func(ctx context.Context, cfg bmr.RecoveryConfig) (*bmr.RecoveryResult, error) {
		// Mirrors what RunRecoveryWithTokenContext actually does against an
		// already-cancelled context: it fails early (e.g. authenticating)
		// with a generic context-cancellation error, not the CLI's clearer
		// message.
		return nil, context.Canceled
	}

	cmd := newBMRRecoverCommand()
	cmd.SetArgs([]string{
		"--token", "brz_rec_test",
		"--server", "https://api.example.com",
	})

	err := cmd.Execute()
	if err == nil {
		t.Fatal("expected Execute to return an error for an interrupted recovery")
	}
	if !strings.Contains(err.Error(), "recovery interrupted by signal") {
		t.Fatalf("err = %q, want it to mention 'recovery interrupted by signal'", err.Error())
	}
}

func TestParseTargetPathOverridesRefusesConflictingDuplicates(t *testing.T) {
	if _, err := parseTargetPathOverrides([]string{"/home=/a", "/home=/b"}); err == nil || !strings.Contains(err.Error(), "/home") {
		t.Fatalf("err = %v, want a refusal naming /home", err)
	}
	got, err := parseTargetPathOverrides([]string{"/home=/a", " /home = /a "})
	if err != nil || len(got) != 1 || got["/home"] != "/a" {
		t.Fatalf("got %v, %v; a repeated identical mapping is one mapping", got, err)
	}
}

// runRecoverCommand runs bmr-recover below the root command, as main does.
func runRecoverCommand(t *testing.T, ctx context.Context, res *bmr.RecoveryResult, runErr error) (stdout, stderr string, err error) {
	t.Helper()
	origRunner, origCtx := runBMRRecovery, recoveryContext
	t.Cleanup(func() { runBMRRecovery, recoveryContext = origRunner, origCtx })
	recoveryContext = func() (context.Context, context.CancelFunc) { return ctx, func() {} }
	runBMRRecovery = func(context.Context, bmr.RecoveryConfig) (*bmr.RecoveryResult, error) { return res, runErr }
	root := newRootCmd()
	var out, errOut strings.Builder
	root.SetOut(&out)
	root.SetErr(&errOut)
	root.SetArgs([]string{"bmr-recover", "--token", "brz_rec_test", "--server", "https://api.example.com"})
	err = root.Execute()
	return out.String(), errOut.String(), err
}

// The recovery is done and only its report failed: the command says so, without
// the usage text, and the result stays what it is. The exit code is not zero.
func TestBMRRecoverCommand_ReportFailed(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	for name, ctx := range map[string]context.Context{"gave up": context.Background(), "stopped while it waited": cancelled} {
		t.Run(name, func(t *testing.T) {
			stdout, stderr, err := runRecoverCommand(t, ctx, &bmr.RecoveryResult{Status: "completed", FilesRestored: 3},
				&bmr.CompletionReportError{Status: "completed", Err: errors.New("status 429")})
			if err == nil {
				t.Fatal("the command succeeded")
			}
			if strings.Contains(stdout+stderr, "Usage:") {
				t.Fatalf("usage text in the output:\n%s%s", stdout, stderr)
			}
			if strings.Count(stderr, "Error:") != 1 || !strings.Contains(stderr, "the recovery itself is finished (status: completed)") || strings.Contains(stderr, "interrupted") {
				t.Fatalf("stderr = %q", stderr)
			}
			var res bmr.RecoveryResult
			if err := json.Unmarshal([]byte(stdout), &res); err != nil || res.Status != "completed" || res.Error != "" || res.FilesRestored != 3 {
				t.Fatalf("stdout = %q %v", stdout, err)
			}
		})
	}
}

// A signal that comes when the recovery is finished and reported changes
// nothing about its result.
func TestBMRRecoverCommand_SignalAfterTheReport(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	stdout, _, err := runRecoverCommand(t, ctx, &bmr.RecoveryResult{Status: "completed"}, nil)
	if err != nil || strings.Contains(stdout, "interrupted") {
		t.Fatalf("stdout = %q %v", stdout, err)
	}
}

// Wrong flags still show how the command is used.
func TestBMRRecoverCommand_WrongFlagsShowTheUsage(t *testing.T) {
	root := newRootCmd()
	var out strings.Builder
	root.SetOut(&out)
	root.SetErr(&out)
	root.SetArgs([]string{"bmr-recover", "--token", "brz_rec_test"})
	if err := root.Execute(); err == nil || !strings.Contains(out.String(), "Usage:") {
		t.Fatalf("output = %q %v", out.String(), err)
	}
}
