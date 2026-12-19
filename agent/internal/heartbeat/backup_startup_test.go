package heartbeat

import (
	"net/http"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/websocket"
)

func TestBackupStartupReport(t *testing.T) {
	for _, socketFirst := range []bool{true, false} {
		h := &Heartbeat{}
		ws := &websocket.Client{}
		h.SetWebSocketClient(ws)
		first, second := h.beginBackupStartup, ws.BeginBackupStartup
		if socketFirst {
			first, second = second, first
		}
		for _, attempt := range []struct {
			start   func(http.Header) func(bool)
			success bool
			want    string
		}{
			{first, false, "[]"}, {second, true, "[]"}, {first, true, ""}, {second, true, ""},
		} {
			headers := http.Header{}
			end := attempt.start(headers)
			end(attempt.success)
			if got := headers.Get("X-Breeze-Backup-In-Flight"); got != attempt.want {
				t.Fatalf("socket first %t: got %q want %q", socketFirst, got, attempt.want)
			}
		}
	}
}

func TestBackupStartupConcurrent(t *testing.T) {
	h := &Heartbeat{}
	results := make(chan string, 2)
	for range 2 {
		go func() {
			headers := http.Header{}
			finish := h.beginBackupStartup(headers)
			results <- headers.Get("X-Breeze-Backup-In-Flight")
			finish(true)
		}()
	}
	if first, next := <-results, <-results; first != "[]" || next != "" {
		t.Fatalf("startup headers: %q then %q", first, next)
	}
}

func TestBackupStartupJournal(t *testing.T) {
	for typ, guidance := range map[string]string{
		"backup_restore":      "Check the restored files",
		"backup_verify":       "Run verification again",
		"backup_test_restore": "Run verification again",
		"backup_run":          "next run",
	} {
		t.Run(typ, func(t *testing.T) {
			root := t.TempDir()
			outbox := newBackupResultOutbox(root)
			newCommandJournal(commandJournalDir(root)).Begin(Command{ID: journalTestCmdID, Type: typ})
			newCommandJournal(commandJournalDir(root)).Recover(outbox)
			got := flushAll(t, outbox)
			if len(got) != 1 || !strings.Contains(got[0].Error, guidance) {
				t.Fatalf("interrupted %s: %+v", typ, got)
			}
		})
	}
}
