package main

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

// loggedRun runs one command as the helper does. It returns the result and the
// lines about its end in backup.log. during runs once the command has started.
func loggedRun(t *testing.T, req backupipc.BackupCommandRequest, mgr *backup.BackupManager, queued bool, during func(*activeCommandCanceller)) (backupipc.BackupCommandResult, []string) {
	t.Helper()
	dir := t.TempDir()
	cfg := config.Default()
	cfg.LogFile = filepath.Join(dir, "agent.log")
	cfg.AgentID, cfg.ServerURL, cfg.AuthToken = "", "", ""
	stop := initLogging(cfg)

	agentSide, helperSide := net.Pipe()
	envelopes := startEnvelopeReader(ipc.NewConn(agentSide))
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	c := newActiveCommandCanceller()
	var tickets []*backupExecutionTicket
	if queued {
		tickets = append(tickets, admitBackupWorkload(newBackupExecutionQueue(), c, req))
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleBackupCommand(ipc.NewConn(helperSide), &ipc.Envelope{ID: req.CommandID, Payload: raw}, mgr, nil, c, tickets...)
	}()
	if during != nil {
		during(c)
	}
	env := nextBackupResult(t, envelopes)
	if req.Async {
		env = nextBackupResult(t, envelopes)
	}
	<-done
	_, _ = agentSide.Close(), helperSide.Close()
	stop()
	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "backup.log"))
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for line := range strings.Lines(string(data)) {
		if strings.Contains(line, "Backup run ") {
			lines = append(lines, line)
		}
	}
	return result, lines
}

// Every kind of backup leaves one line with its job and reason in backup.log.
func TestFailedRunIsLogged(t *testing.T) {
	for _, command := range []string{"backup_run", "mssql_backup", "hyperv_backup"} {
		for _, async := range []bool{false, true} {
			result, lines := loggedRun(t, backupipc.BackupCommandRequest{CommandID: "cmd-1", CommandType: command, Async: async, Payload: []byte(`{"jobId":"job-1"}`)}, nil, false, nil)
			if result.Success || result.Stderr == "" {
				t.Fatalf("%s did not fail: %+v", command, result)
			}
			if len(lines) != 1 || !strings.Contains(lines[0], "Backup run ended with an error") || !strings.Contains(lines[0], "WARN") || !strings.Contains(lines[0], "job-1") || !strings.Contains(lines[0], command) || !strings.Contains(lines[0], result.Stderr) {
				t.Errorf("%s: %q, reason %q", command, lines, result.Stderr)
			}
		}
	}
}

// Only a backup_stop is a stop. A run that loses its connection fails.
func TestStoppedRunIsNoError(t *testing.T) {
	stop := func(payload string) func(*activeCommandCanceller) {
		return func(c *activeCommandCanceller) {
			executeCommand(backupipc.BackupCommandRequest{CommandType: "backup_stop", Payload: []byte(payload)}, nil, nil, nil, c)
		}
	}
	for name, end := range map[string]func(*activeCommandCanceller){
		"this job":        stop(`{"jobId":"job-1"}`),
		"every job":       stop(`{}`),
		"connection lost": func(c *activeCommandCanceller) { c.cancelAll() },
	} {
		for _, queued := range []bool{false, true} {
			provider := newBlockingRunProvider()
			root := t.TempDir()
			if err := os.WriteFile(filepath.Join(root, "file"), []byte("x"), 0600); err != nil {
				t.Fatal(err)
			}
			mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, Paths: []string{root}})
			result, lines := loggedRun(t, backupipc.BackupCommandRequest{CommandID: "job-1", CommandType: "backup_run", Async: true}, mgr, queued, func(c *activeCommandCanceller) {
				<-provider.started
				end(c)
			})
			level, message := "INFO", "Backup run was stopped on request"
			if name == "connection lost" {
				level, message = "WARN", "Backup run ended with an error"
			}
			if result.Success || len(lines) != 1 || !strings.Contains(lines[0], level) || !strings.Contains(lines[0], message) || !strings.Contains(lines[0], "job-1") {
				t.Errorf("%s, queued %v: %q, result %+v", name, queued, lines, result)
			}
		}
	}
}

// A part that was saved before the stop is a success and needs no line. An
// error of its own, such as a store that refused that part, stays an error.
func TestStoppedRunWithResult(t *testing.T) {
	for _, tc := range []struct {
		result backupipc.BackupCommandResult
		want   string
	}{
		{ok("{}"), ""},
		{fail("backup stopped"), "stopped on request"},
		{fail("context canceled"), "stopped on request"},
		{fail("storage refused the manifest"), "ended with an error"},
	} {
		buf := &syncBuffer{}
		logging.Init("text", "info", buf)
		t.Cleanup(func() { logging.Init("text", "info", os.Stderr) })
		logUnfinishedRun(backupipc.BackupCommandRequest{CommandID: "job-1", CommandType: "backup_run"}, tc.result, true)
		if got := buf.String(); tc.want == "" && got != "" || !strings.Contains(got, tc.want) {
			t.Errorf("%+v: %q", tc.result, got)
		}
	}
}

func TestLoggedReason(t *testing.T) {
	got := loggedReason(`Put "https://user:pass@store.example/b/nul.gz?X-Amz-Signature=secret&a=b#c": dial tcp: refused; get s3://key:pw@bucket/x: C:\data\nul: open`)
	if want := `Put "https://store.example/b/nul.gz": dial tcp: refused; get s3://bucket/x: C:\data\nul: open`; got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	got = loggedReason("https://a.example/%zz?sig=secret " + strings.Repeat("é", maxLoggedReason) + " the cause")
	if strings.Contains(got, "secret") || !strings.HasSuffix(got, " the cause") || len(got) > maxLoggedReason+8 {
		t.Errorf("%d bytes: %.60s", len(got), got)
	}
}
