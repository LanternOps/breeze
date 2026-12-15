//go:build windows

package helper

import (
	"fmt"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// The real session lookup and the real stop, on a process standing in for
// Assist. A status file in another session's folder names it.
func TestWindowsSessionStatusPIDStopsOnlyItsOwnSession(t *testing.T) {
	var own uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &own); err != nil {
		t.Fatal(err)
	}
	ping, err := exec.LookPath("ping.exe")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(ping, "-n", "120", "127.0.0.1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-exited })
	pid := cmd.Process.Pid

	// Only the status file may lead to the process, not the process list.
	orig := listHelperInstancesFunc
	listHelperInstancesFunc = func(string) ([]helperInstance, error) { return nil, nil }
	t.Cleanup(func() { listHelperInstancesFunc = orig })

	run := func(key string) {
		t.Helper()
		mgr, base := brandingHarness(t, key)
		mgr.binaryPath = ping
		mgr.stopIfOursFunc = stopByPIDIfOurs
		state := newSessionState(key, base)
		writeStatus(t, state, fmt.Sprintf("version: 0.14.0\npid: %d\n", pid))
		state.refreshPID()
		if state.pid != pid {
			t.Fatalf("setup: pid = %d, want %d", state.pid, pid)
		}
		if err := mgr.ensureStoppedSession(state); err != nil {
			t.Fatal(err)
		}
	}

	run(strconv.FormatUint(uint64(own)+1000, 10))
	select {
	case <-exited:
		t.Fatal("a status file in another session stopped the process")
	case <-time.After(time.Second):
	}
	run(strconv.FormatUint(uint64(own), 10))
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("the process in the session's own status file was not stopped")
	}
}

func TestWindowsSessionPinKeepsThePID(t *testing.T) {
	cmd := exec.Command("ping.exe", "-n", "120", "127.0.0.1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := cmd.Process.Pid
	_, release, pinErr := pinProcess(pid)
	_ = cmd.Process.Kill()
	_ = cmd.Wait() // closes cmd's own handle
	if pinErr != nil {
		t.Fatal(pinErr)
	}
	defer release()
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		t.Fatalf("the PID was let go while pinned: %v", err)
	}
	_ = windows.CloseHandle(h)
}
