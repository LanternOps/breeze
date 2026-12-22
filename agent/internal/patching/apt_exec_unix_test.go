//go:build !windows

package patching

import (
	"strings"
	"testing"
	"time"
)

func TestRunAptExecAppendsEnvAndClosesStdin(t *testing.T) {
	out, err := runAptExec(aptExec{Timeout: 10 * time.Second, Env: []string{"BREEZE_APT_TEST=1"}, Name: "env"})
	if err != nil {
		t.Fatalf("env: %v", err)
	}
	if !strings.Contains(string(out), "BREEZE_APT_TEST=1") || !strings.Contains(string(out), "PATH=") {
		t.Fatalf("env output lacks the appended var or the inherited PATH:\n%s", out)
	}
	// cat with a terminal or an open pipe on stdin would block until the
	// timeout; with stdin on the null device it exits at once.
	start := time.Now()
	if _, err := runAptExec(aptExec{Timeout: 5 * time.Second, Combined: true, Name: "cat"}); err != nil {
		t.Fatalf("cat: %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("cat waited on stdin")
	}
}

func TestRunAptExecTimeout(t *testing.T) {
	_, err := runAptExec(aptExec{Timeout: 200 * time.Millisecond, Name: "sleep", Args: []string{"5"}})
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("err = %v, want a timeout", err)
	}
}
