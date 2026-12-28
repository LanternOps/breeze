package heartbeat

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/promptidentity"
)

func TestTrayIconFetchReadsAtMost64KiBPlusOne(t *testing.T) {
	const announcedBytes = 65_536
	payload := make([]byte, 1<<20)
	copy(payload, trayIconFixture(t).Data)
	// The announced prefix matches the digest. Reading the extra byte tells the
	// store that the body is oversized even when its content length is unknown.
	digest := fmt.Sprintf("%x", sha256.Sum256(payload[:announcedBytes]))
	body := bytes.NewReader(payload)
	h := newFailoverTestHeartbeat(
		&config.Config{ServerURL: "https://example.test", AgentID: failoverTestAgentID, AuthToken: "test-token"},
		failoverRoundTripper(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusOK, ContentLength: -1, Body: io.NopCloser(body)}, nil
		}),
	)
	dir := t.TempDir()
	h.initPromptIdentity(dir)
	_, _, err := h.promptIdentity.Apply(&promptidentity.HeartbeatBlock{
		State: promptidentity.StateSet, ScopeID: hbScopeA,
		TrayIcon: &promptidentity.TrayIconMeta{Sha256: digest, Bytes: announcedBytes},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.promptIdentity.FetchTrayIcon(t.Context(), digest); err == nil {
		t.Error("expected the store to reject the oversized tray icon")
	}
	if got := len(payload) - body.Len(); got != announcedBytes+1 {
		t.Errorf("read %d response bytes, want %d", got, announcedBytes+1)
	}
	if _, err := os.Stat(filepath.Join(dir, promptidentity.DirName, promptidentity.TrayIconFile)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("expected tray.bin to be absent after rejection, stat returned %v", err)
	}
}
