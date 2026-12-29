package bmr

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// TestProviderFromAuthenticatedConfig_RefusesNonS3CloudProviders pins the
// providers bare-metal recovery can read from: a local path or S3-compatible
// storage, the only two a backup destination can be configured with. A
// config naming Azure Blob, Google Cloud Storage or native Backblaze B2 must
// fail with a clear "unsupported backup provider" error: no client is built
// and no nil provider is returned alongside a nil error.
func TestProviderFromAuthenticatedConfig_RefusesNonS3CloudProviders(t *testing.T) {
	cases := []struct {
		provider string
		details  map[string]any
	}{
		{"azure_blob", map[string]any{"accountName": "acct", "accountKey": "a2V5", "container": "c"}},
		{"azure", map[string]any{"accountName": "acct", "accountKey": "a2V5", "container": "c"}},
		{"google_cloud", map[string]any{"bucket": "b", "credentialsJson": `{"type":"service_account"}`}},
		{"gcs", map[string]any{"bucket": "b", "credentialsJson": `{"type":"service_account"}`}},
		{"backblaze", map[string]any{"keyId": "k", "appKey": "s", "bucket": "b"}},
		{"b2", map[string]any{"keyId": "k", "appKey": "s", "bucket": "b"}},
	}
	for _, tc := range cases {
		t.Run(tc.provider, func(t *testing.T) {
			provider, err := providerFromAuthenticatedConfig(map[string]any{
				"provider":       tc.provider,
				"providerConfig": tc.details,
			})
			if provider != nil {
				t.Fatalf("provider = %T, want nil", provider)
			}
			want := fmt.Sprintf("unsupported backup provider %q", tc.provider)
			if err == nil || err.Error() != want {
				t.Fatalf("err = %v, want %q", err, want)
			}
		})
	}
}

// TestProviderFromAuthenticatedConfig_InfersOnlyLocalAndS3 pins provider
// inference for a config with no provider field: a path means local, a
// bucket means S3, and nothing else is guessed from credential-shaped keys.
func TestProviderFromAuthenticatedConfig_InfersOnlyLocalAndS3(t *testing.T) {
	for name, details := range map[string]map[string]any{
		"container key":       {"container": "c", "accountName": "acct", "accountKey": "a2V5"},
		"containerName key":   {"containerName": "c", "accountName": "acct", "accountKey": "a2V5"},
		"credentialsJson key": {"credentialsJson": `{"type":"service_account"}`},
		"credentials key":     {"credentials": `{"type":"service_account"}`},
		"appKey key":          {"appKey": "s", "keyId": "k"},
		"keyID key":           {"keyID": "k"},
	} {
		t.Run(name, func(t *testing.T) {
			provider, err := providerFromAuthenticatedConfig(map[string]any{"providerConfig": details})
			if provider != nil {
				t.Fatalf("provider = %T, want nil", provider)
			}
			if err == nil || err.Error() != `unsupported backup provider ""` {
				t.Fatalf("err = %v, want unsupported backup provider \"\"", err)
			}
		})
	}

	local, err := providerFromAuthenticatedConfig(map[string]any{"providerConfig": map[string]any{"path": t.TempDir()}})
	if err != nil || local == nil {
		t.Fatalf("path-only config: provider=%v err=%v, want a local provider", local, err)
	}
	s3, err := providerFromAuthenticatedConfig(map[string]any{"providerConfig": map[string]any{"bucket": "b", "region": "us-east-1"}})
	if err != nil || s3 == nil {
		t.Fatalf("bucket-only config: provider=%v err=%v, want an S3 provider", s3, err)
	}
}

// TestProviderFromAuthenticatedConfig_S3CompatibleEndpoint pins Backblaze B2
// (and any other S3-compatible service) reached through the S3 provider with
// a custom endpoint: the configured endpoint must be the one the provider
// talks to, not AWS.
func TestProviderFromAuthenticatedConfig_S3CompatibleEndpoint(t *testing.T) {
	var (
		mu    sync.Mutex
		paths []string
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>`))
	}))
	defer server.Close()

	provider, err := providerFromAuthenticatedConfig(map[string]any{
		"provider": "s3",
		"providerConfig": map[string]any{
			"bucket":    "bucket-1",
			"region":    "us-west-004",
			"endpoint":  server.URL,
			"accessKey": "abc",
			"secretKey": "def",
		},
	})
	if err != nil {
		t.Fatalf("providerFromAuthenticatedConfig: %v", err)
	}
	if provider == nil {
		t.Fatal("expected provider")
	}
	if err := provider.Download("snapshots/s/manifest.json", filepath.Join(t.TempDir(), "manifest.json")); err == nil {
		t.Fatal("expected the fake endpoint's NoSuchKey to surface as an error")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(paths) == 0 {
		t.Fatal("the configured S3-compatible endpoint received no request")
	}
	if want := "/bucket-1/snapshots/s/manifest.json"; paths[0] != want {
		t.Fatalf("endpoint request path = %q, want %q", paths[0], want)
	}
}

// TestRunRecoveryWithToken_UnsupportedProviderFailsCleanly drives the whole
// token flow with a bootstrap whose backup config names Azure Blob: recovery
// must report a failed completion carrying the unsupported-provider error and
// return an error, with no panic and nothing restored.
func TestRunRecoveryWithToken_UnsupportedProviderFailsCleanly(t *testing.T) {
	var completed bool
	var completionResult RecoveryResult
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/backup/bmr/recover/authenticate":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bootstrap": BootstrapResponse{
					Version:     BootstrapResponseVersion,
					TokenID:     "token-1",
					DeviceID:    "device-1",
					SnapshotID:  "db-snapshot-1",
					RestoreType: "bare_metal",
					Snapshot: &AuthenticatedSnapshot{
						ID:         "db-snapshot-1",
						SnapshotID: "bmr-session-snapshot",
					},
					BackupConfig: &AuthenticatedProviderConfig{
						ID:       "cfg-1",
						Provider: "azure_blob",
						ProviderConfig: map[string]any{
							"accountName": "acct",
							"accountKey":  "a2V5",
							"container":   "c",
						},
					},
					AuthenticatedAt: "2026-03-31T12:00:00.000Z",
				},
			})
		case "/api/v1/backup/bmr/recover/complete":
			var payload struct {
				Result RecoveryResult `json:"result"`
			}
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode complete payload: %v", err)
			}
			completed = true
			completionResult = payload.Result
			_ = json.NewEncoder(w).Encode(map[string]any{"restoreJobId": "restore-1", "status": payload.Result.Status})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	result, err := RunRecoveryWithToken(RecoveryConfig{
		RecoveryToken: "brz_rec_test",
		ServerURL:     server.URL,
	})
	const want = `unsupported backup provider "azure_blob"`
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("err = %v, want it to contain %q", err, want)
	}
	if result == nil {
		t.Fatal("expected a recovery result alongside the error")
	}
	if !completed {
		t.Fatal("recovery completion was not reported to the server")
	}
	if !strings.Contains(completionResult.Error, want) {
		t.Fatalf("completion error = %q, want it to contain %q", completionResult.Error, want)
	}
	if completionResult.FilesRestored != 0 {
		t.Fatalf("completion filesRestored = %d, want 0", completionResult.FilesRestored)
	}
}
