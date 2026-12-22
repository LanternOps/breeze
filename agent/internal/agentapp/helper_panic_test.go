package agentapp

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

const helperPanicChildEnv = "BREEZE_TEST_HELPER_PANIC_CHILD"

// TestHelperPanicChild is the process TestWebRTCCallbackPanicExitCode starts.
// It panics in a guarded callback on a goroutine of its own, as pion does.
func TestHelperPanicChild(t *testing.T) {
	mode := os.Getenv(helperPanicChildEnv)
	if mode == "" {
		t.Skip("only runs as a child of TestWebRTCCallbackPanicExitCode")
	}
	logging.Init("text", "info", os.Stdout)
	if mode == "helper" {
		installHelperPanicExit("desktop helper", ipc.HelperRoleSystem)
	}
	go rtcguard.Func1("control channel message", panickingCallback)([]byte("x"))
	select {} // the panic ends the process
}

func panickingCallback(data []byte) { _ = data[len(data)] }

// The exit code decides how long the agent waits before it starts the helper
// again, so it is tested on a real process.
func TestWebRTCCallbackPanicExitCode(t *testing.T) {
	run := func(t *testing.T, mode string) (code int, stdout, stderr string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHelperPanicChild$", "-test.timeout=60s")
		cmd.Env = append(os.Environ(), helperPanicChildEnv+"="+mode)
		var out, errOut bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errOut
		err := cmd.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			t.Fatalf("child did not fail: %v\n%s", err, out.String())
		}
		return exit.ExitCode(), out.String(), errOut.String()
	}

	t.Run("helper process", func(t *testing.T) {
		code, stdout, stderr := run(t, "helper")
		if code != 3 {
			t.Fatalf("exit code = %d, want 3\n%s", code, stderr)
		}
		for _, want := range []string{"helper panic caught in a WebRTC callback", "control channel message", "index out of range", "panickingCallback"} {
			if !strings.Contains(stdout, want) {
				t.Errorf("log lacks %q:\n%s", want, stdout)
			}
		}
		for _, want := range []string{"helper panic: ", "index out of range", "panickingCallback"} {
			if !strings.Contains(stderr, want) {
				t.Errorf("stderr lacks %q:\n%s", want, stderr)
			}
		}
	})

	t.Run("agent process", func(t *testing.T) {
		code, stdout, stderr := run(t, "agent")
		if code != 2 {
			t.Fatalf("exit code = %d, want Go's own 2\n%s", code, stderr)
		}
		if !strings.Contains(stderr, "panic: runtime error: index out of range") || !strings.Contains(stderr, "panickingCallback") {
			t.Errorf("stderr is not Go's own panic report:\n%s", stderr)
		}
		if strings.Contains(stdout, "helper panic") {
			t.Errorf("the agent's own process took the helper's exit:\n%s", stdout)
		}
	})
}

// A server that does not answer must not keep a crashed helper alive.
func TestRunAtMost(t *testing.T) {
	ran := false
	runAtMost(time.Minute, func() { ran = true })
	if !ran {
		t.Error("runAtMost returned before fn was done")
	}

	release := make(chan struct{})
	defer close(release)
	returned := make(chan struct{})
	go func() {
		defer close(returned)
		runAtMost(time.Millisecond, func() { <-release })
	}()
	select {
	case <-returned:
	case <-time.After(10 * time.Second):
		t.Fatal("runAtMost waited past its limit")
	}
}

// Only runHelperProcessWith may install the exit, and it must do so before a
// client can host a session.
func TestOnlyTheHelperProcessInstallsThePanicExit(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	const call = "installHelperPanicExit(name, role)"
	if n := strings.Count(string(src), "installHelperPanicExit("); n != 1 {
		t.Fatalf("main.go calls installHelperPanicExit %d times, want 1", n)
	}
	_, body, ok := strings.Cut(string(src), "\nfunc runHelperProcessWith(")
	if !ok {
		t.Fatal("runHelperProcessWith not found")
	}
	body, _, _ = strings.Cut(body, "\n}\n")
	installed := strings.Index(body, call)
	for _, client := range []string{"runLinuxDesktopHelperClient(", "sup.Run("} {
		if at := strings.Index(body, client); installed < 0 || at < 0 || installed > at {
			t.Errorf("runHelperProcessWith must install the panic exit before %s (install at %d, client at %d)", client, installed, at)
		}
	}
}
