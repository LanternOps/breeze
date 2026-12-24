package agentapp

import (
	"bytes"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

const helperPanicChildEnv = "BREEZE_TEST_HELPER_PANIC_CHILD"

// TestHelperPanicChild is the process TestWebRTCCallbackPanicExitCode starts.
// It panics on a goroutine of a session: in a guarded callback, as pion runs
// them, on the input worker, or in the log shipper. "flush" has a real shipper
// whose transport panics when the first panic is reported.
func TestHelperPanicChild(t *testing.T) {
	mode := os.Getenv(helperPanicChildEnv)
	if mode == "" {
		t.Skip("only runs as a child of TestWebRTCCallbackPanicExitCode")
	}
	logging.Init("text", "info", os.Stdout)
	process, what, _ := strings.Cut(mode, " ")
	if process == "helper" {
		installHelperPanicExit("desktop helper", ipc.HelperRoleSystem)
	}
	switch what {
	case "input worker":
		_ = desktop.NewSafeInput(panickingInput{}, "test").SendKeyDown("a")
		select {}
	case "flush":
		startPanickingShipper()
	case "shipper":
		startPanickingShipper()
		log.Error("something to ship")
		logging.StopShipper()
		select {}
	}
	go rtcguard.Func1("control channel message", panickingCallback)([]byte("x"))
	select {} // the panic ends the process
}

type panickingTransport struct{}

func (panickingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	panic("transport failed")
}

type testToken struct{}

func (testToken) Reveal() string { return "token" }

func startPanickingShipper() {
	logging.InitShipper(logging.ShipperConfig{
		ServerURL:  func() string { return "https://server.invalid" },
		AgentID:    "agent",
		AuthToken:  testToken{},
		HTTPClient: &http.Client{Transport: panickingTransport{}},
		MinLevel:   "error",
	})
}

type panickingInput struct{ desktop.InputHandler }

func (panickingInput) HandleEvent(desktop.InputEvent) error { panic("injection failed") }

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
		for _, want := range []string{"helper panic caught outside the main goroutine", "control channel message", "index out of range", "panickingCallback"} {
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

	t.Run("input worker of a helper process", func(t *testing.T) {
		code, stdout, stderr := run(t, "helper input worker")
		if code != 3 {
			t.Fatalf("exit code = %d, want 3\n%s", code, stderr)
		}
		if !strings.Contains(stdout, "input worker") || !strings.Contains(stdout, "injection failed") {
			t.Errorf("log does not name the goroutine and the panic:\n%s", stdout)
		}
	})

	t.Run("input worker of the agent process", func(t *testing.T) {
		code, stdout, stderr := run(t, "agent input worker")
		if code != 2 || strings.Contains(stdout, "helper panic") {
			t.Fatalf("exit code = %d, want Go's own 2 and no helper report\n%s\n%s", code, stdout, stderr)
		}
		// A child that only ran into its test timeout exits with 2 as well.
		if !strings.Contains(stderr, "panic: injection failed") {
			t.Errorf("stderr is not Go's own report of the panic:\n%s", stderr)
		}
	})

	t.Run("last log flush of a helper process", func(t *testing.T) {
		code, _, stderr := run(t, "helper flush")
		if code != 3 {
			t.Fatalf("exit code = %d, want 3\n%s", code, stderr)
		}
		if !strings.Contains(stderr, "helper panic: runtime error: index out of range") {
			t.Errorf("stderr lacks the report of the first panic:\n%s", stderr)
		}
	})

	t.Run("log shipper of a helper process", func(t *testing.T) {
		code, stdout, stderr := run(t, "helper shipper")
		if code != 3 {
			t.Fatalf("exit code = %d, want 3\n%s", code, stderr)
		}
		if !strings.Contains(stdout, "where=\"log shipper\"") || !strings.Contains(stderr, "helper panic: transport failed") {
			t.Errorf("the panic is not reported:\n%s\n%s", stdout, stderr)
		}
	})

	t.Run("log shipper of the agent process", func(t *testing.T) {
		code, stdout, stderr := run(t, "agent shipper")
		if code != 2 || !strings.Contains(stderr, "panic: transport failed") || strings.Contains(stdout, "helper panic") {
			t.Fatalf("exit code = %d, want Go's own 2 and its own report\n%s\n%s", code, stdout, stderr)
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
	runAtMost(time.Minute, func() { panic("must not end the process") })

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
