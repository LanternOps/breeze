package backup

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

const abcMD5 = "kAFQmDzST7DWlj99KOF/cg=="

func digestJournal(t *testing.T) *snapshotJournal {
	t.Helper()
	j, _, err := openSnapshotJournal(t.TempDir(), "dest", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(j.Abandon)
	j.header.VerifyStoredEntries = true
	return j
}

func digestEntry(j *snapshotJournal, name string) SnapshotFile {
	return SnapshotFile{SourcePath: name, BackupPath: "snapshots/" + j.snapshotID + "/files/" + name,
		Size: 3, ModTime: time.Now().Add(-verifiedTestAge).UTC(), Checksum: digestBytes([]byte("abc")).SHA256}
}

func TestDigestJournalRecordVerdict(t *testing.T) {
	for _, check := range []storedObjectCheck{storedCheckOK, storedCheckNone, storedCheckMismatch, storedCheckMissing} {
		t.Run(string(check), func(t *testing.T) {
			j := digestJournal(t)
			e := digestEntry(j, "src")
			if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
				t.Fatal(err)
			}
			v := &resumeVerifier{journal: j, generation: j.baseGeneration()}
			if check == storedCheckMismatch && !j.retractsTrust(e.SourcePath, journalEntryLine{SnapshotFile: e, Verification: &journalVerification{StoredObjectCheck: check}}) {
				t.Error("losing a mismatch record would leave stale upload evidence")
			}
			v.recordEvidence(backupFile{modTime: e.ModTime}, e, check, time.Now(), time.Now())
			rec := j.verifications[e.SourcePath]
			want := check == storedCheckOK || check == storedCheckNone
			if rec.StoredObjectCheck != check || (rec.Upload != nil) != want {
				t.Fatalf("verdict %q, upload evidence %v", check, rec.Upload)
			}
		})
	}
}

func TestDigestJournalUnstableSource(t *testing.T) {
	for _, kind := range []string{"volatile", "recent"} {
		t.Run(kind, func(t *testing.T) {
			j := digestJournal(t)
			e := digestEntry(j, "src")
			if kind == "volatile" {
				e.Volatile = true
			} else {
				e.ModTime = time.Now().Add(-racyModTimeMargin / 2)
			}
			if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
				t.Fatal(err)
			}
			if j.verifications[e.SourcePath].Upload != nil {
				t.Error("recorded unstable upload")
			}
			f := backupFile{sourcePath: e.SourcePath, size: e.Size, modTime: e.ModTime}
			if _, ok := j.Lookup(f.sourcePath, f.size, f.modTime); !ok {
				t.Fatal("lost plain entry")
			}
			// Simulate an older helper that persisted evidence despite instability.
			if err := j.recordVerification(e, journalVerification{Upload: &uploadEvidence{"B", abcMD5}}); err != nil {
				t.Fatal(err)
			}
			p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true, match: true}
			v := newResumeVerifier(j, p, j.snapshotID)
			reuse, checked, err := v.reusable(t.Context(), f, e)
			if err != nil || reuse || !checked || p.heads != 0 || j.verifications[f.sourcePath].Upload != nil {
				t.Fatalf("reuse %v checked %v heads %d err %v", reuse, checked, p.heads, err)
			}
		})
	}
}

type headTransport func(*http.Request) (*http.Response, error)

func (f headTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func digestResumeWriter(t *testing.T, id string, client *http.Client) *storagesession.WriteProvider {
	return testDigestSession(t, id, client, false)
}

func testDigestSession(t *testing.T, id string, client *http.Client, lapsed bool) *storagesession.WriteProvider {
	t.Helper()
	const origin = "https://broker.example"
	d := &storagesession.Descriptor{
		Version:           storagesession.ProtocolVersion,
		BaseURL:           origin,
		SessionID:         "023e4567-e89b-42d3-a456-426614174000",
		Token:             strings.Repeat("a", 43),
		Scope:             storagesession.ScopeSnapshotWrite,
		SnapshotID:        id,
		ExpiresAt:         time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339),
		Deadline:          time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		MaxBatch:          100,
		PartSizeBytes:     64 << 20,
		ConditionalWrites: true,
		Capabilities:      []string{"resolve_batch", "put", "multipart", "list", "delete", "resume", "digest_put", "head"},
	}
	if lapsed {
		d.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
		d.Capabilities = append(d.Capabilities, "renew")
	}
	creds := storagesession.Credentials{AgentID: "agent", AgentToken: "test", ControlPlaneOrigins: []string{origin}}
	p, err := storagesession.NewWriteProvider(t.Context(), d, creds, storagesession.Options{ControlClient: client, StorageClient: client})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	if err := p.EnableDigests("B", ""); err != nil {
		t.Fatal(err)
	}
	return p
}

func digestResumeFiles(t *testing.T, j *snapshotJournal) []backupFile {
	t.Helper()
	var files []backupFile
	for _, name := range []string{"a", "b"} {
		e := digestEntry(j, name)
		if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
			t.Fatal(err)
		}
		files = append(files, backupFile{sourcePath: name, size: e.Size, modTime: e.ModTime})
	}
	return files
}

func TestDigestResumeWriteProvider(t *testing.T) {
	for _, mode := range []string{"match", "forbidden", "not_found", "missing", "malformed", "502", "canceled", "revoked"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			j := digestJournal(t)
			files := digestResumeFiles(t, j)
			keys := []string{j.entries["a"].BackupPath, j.entries["b"].BackupPath}
			partial := mode == "forbidden" || mode == "missing" || mode == "malformed"
			var calls atomic.Int32
			var published atomic.Bool
			client := &http.Client{Transport: headTransport(func(r *http.Request) (*http.Response, error) {
				if mode == "match" && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/objects:resolve") {
					defer func() { _ = r.Body.Close() }()
					var req struct {
						Requests []struct{ Method, Key, MD5 string }
					}
					key, _ := ControlObjectKey(j.snapshotID, AttestationRoleManifest)
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Requests) != 1 || req.Requests[0].Method != "PUT" || req.Requests[0].Key != key {
						t.Error("expected only the manifest PUT")
						return &http.Response{StatusCode: 400, Body: http.NoBody}, nil
					}
					body := fmt.Sprintf(`{"objects":[{"method":"PUT","key":%q,"headers":{"content-md5":%q},"url":"https://store.example/manifest","expiresAt":%q}]}`, key, req.Requests[0].MD5, time.Now().Add(time.Minute).Format(time.RFC3339))
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
				}
				if mode == "match" && r.Method == http.MethodPut && r.URL.String() == "https://store.example/manifest" {
					defer func() { _ = r.Body.Close() }()
					data, err := io.ReadAll(r.Body)
					sum := md5.Sum(data)
					if err != nil || r.Header.Get("Content-MD5") != base64.StdEncoding.EncodeToString(sum[:]) || published.Swap(true) {
						t.Error("invalid or repeated manifest PUT")
					}
					return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
				}
				if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/objects:head") {
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
					return nil, errors.New("only metadata checks allowed")
				}
				defer func() { _ = r.Body.Close() }()
				var req struct{ Keys []string }
				want := keys
				if calls.Add(1) > 1 && partial {
					want = keys[:1]
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !slices.Equal(req.Keys, want) {
					t.Errorf("unexpected HEAD keys %v err %v", req.Keys, err)
				}
				status := http.StatusOK
				object := func(k string) string {
					return fmt.Sprintf(`{"key":%q,"size":3,"etag":"900150983cd24fb0d6963f7d28e17f72"}`, k)
				}
				good := object(keys[1])
				var body string
				switch mode {
				case "match":
					body = fmt.Sprintf(`{"objects":[%s,%s]}`, good, object(keys[0]))
				case "forbidden", "not_found":
					body = fmt.Sprintf(`{"objects":[%s],"denied":[{"key":%q,"code":%q}]}`, good, keys[0], mode)
				case "missing":
					body = fmt.Sprintf(`{"objects":[%s]}`, good)
				case "malformed":
					body = fmt.Sprintf(`{"objects":[%s,{"key":%q,"size":"bad"}]}`, good, keys[0])
				case "502":
					status, body = 502, `{"code":"storage_error"}`
				case "revoked":
					status, body = 410, `{"code":"session_revoked"}`
				case "canceled":
					cancel()
					return nil, ctx.Err()
				}
				return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			p := digestResumeWriter(t, j.snapshotID, client)
			v := newResumeVerifier(j, p, j.snapshotID)
			v.openSource = forbiddenSource{t}.open
			v.prepareReadBacks(p, files)
			for i, f := range files {
				reuse, checked, err := v.reusable(ctx, f, j.entries[f.sourcePath])
				if mode == "canceled" || mode == "revoked" {
					want := providers.ErrStorageSessionUnavailable
					if mode == "canceled" {
						want = errBackupStopped
					}
					if !errors.Is(err, want) || reuse || checked || j.verifications[f.sourcePath].Upload == nil {
						t.Fatalf("reuse %v checked %v err %v want %v", reuse, checked, err, want)
					}
					break
				}
				want := mode == "match" || (i == 1 && mode != "502")
				// Item e: a failed seed HEAD batch counts as no checked progress.
				if err != nil || checked != (mode != "502" && (!partial || i == 1)) || reuse != want || (j.verifications[f.sourcePath].Upload != nil) != want {
					t.Fatalf("file %d reuse %v checked %v err %v", i, reuse, checked, err)
				}
			}
			wantCalls := int32(1)
			if partial || mode == "502" {
				wantCalls = 2
			}
			if n := calls.Load(); n != wantCalls {
				t.Fatalf("HEAD calls %d", n)
			}
			if mode == "match" {
				snapshot := &Snapshot{ID: j.snapshotID, Files: []SnapshotFile{j.entries["a"], j.entries["b"]}}
				if err := v.confirmStoredBeforePublish(p, snapshot); err != nil {
					t.Fatal(err)
				}
				if _, err := publishSnapshotManifest(ctx, p, t.TempDir(), nil, snapshot); err != nil || !published.Load() {
					t.Fatalf("check-only resume did not publish: %v", err)
				}
			}
		})
	}
}

type forbiddenSource struct{ t *testing.T }

func (f forbiddenSource) open(string) (io.ReadCloser, error) { return io.NopCloser(f), nil }
func (f forbiddenSource) Read([]byte) (int, error) {
	f.t.Error("read seed source")
	return 0, errors.New("source read forbidden")
}

type failedDigestChecker struct{ *digestIssuer }

func (p failedDigestChecker) CheckDigests(context.Context, []string, func(string) (int64, string, string)) (map[string]bool, error) {
	p.heads++
	return nil, errors.New("metadata temporarily unavailable")
}

func TestDigestResumeTransientError(t *testing.T) {
	j := digestJournal(t)
	p := failedDigestChecker{&digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true}}
	files := digestResumeFiles(t, j)
	v := newResumeVerifier(j, p, j.snapshotID)
	v.prepareReadBacks(p, files)
	for _, f := range files {
		reuse, _, err := v.reusable(t.Context(), f, j.entries[f.sourcePath])
		if err != nil || reuse || j.verifications[f.sourcePath].Upload != nil {
			t.Fatalf("reuse %v err %v", reuse, err)
		}
	}
	if p.heads != 1 {
		t.Fatalf("retried failed window %d times", p.heads)
	}
}

type overlapChecker struct {
	*digestIssuer
	started chan int
}

func (p *overlapChecker) CheckSeedDigests(ctx context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	p.started <- len(keys)
	return p.CheckDigests(ctx, keys, expected)
}

func TestSeedReplayOverlapsNextWindow(t *testing.T) {
	j := &snapshotJournal{snapshotID: "seed", appendOnly: true}
	p := &overlapChecker{&digestIssuer{t: t, match: true}, make(chan int, 4)}
	v := &resumeVerifier{journal: j, checker: p, seed: true, snapshotID: j.snapshotID}
	var lines []journalEntryLine
	for i := range 401 {
		lines = append(lines, journalEntryLine{SnapshotFile: digestEntry(j, fmt.Sprint(i)), Verification: &journalVerification{Upload: &uploadEvidence{"B", abcMD5}}})
	}
	replay := func(visit func(journalEntryLine) error) error {
		for _, line := range lines {
			if err := visit(line); err != nil {
				return err
			}
		}
		return nil
	}
	first := true
	err := v.visitReplay(t.Context(), p, replay, func(line journalEntryLine) error {
		match, err := v.metadataMatch(t.Context(), journalEntryKey(line.SnapshotFile), line.SnapshotFile)
		if err != nil || !match {
			return fmt.Errorf("match=%v err=%v", match, err)
		}
		if first {
			first = false
			for _, want := range []int{400, 1} {
				select {
				case n := <-p.started:
					if n != want {
						return fmt.Errorf("batch=%d want %d", n, want)
					}
				case <-time.After(time.Second):
					return errors.New("next window did not start during first visit")
				}
			}
		}
		return nil
	})
	if err != nil || p.heads != 2 {
		t.Fatalf("calls=%d err=%v", p.heads, err)
	}
}

// Exercise the actual renew retry loop under virtual time. Pass its error
// unchanged to the out-of-order upload worker.
func lapsedRenewError(t *testing.T) error {
	var result error
	synctest.Test(t, func(t *testing.T) {
		attempts := 0
		p := testDigestSession(t, brokeredJournalID, &http.Client{Transport: headTransport(func(r *http.Request) (*http.Response, error) {
			defer func() { _ = r.Body.Close() }()
			if !strings.HasSuffix(r.URL.Path, "/renew") {
				t.Errorf("unexpected operation %s", r.URL.Path)
			}
			attempts++
			return nil, io.ErrUnexpectedEOF
		})}, true)
		result = p.AwaitWriteAccess(t.Context())
		if attempts < 2 || result == nil {
			t.Fatalf("attempts=%d err=%v", attempts, result)
		}
	})
	return result
}

type proofChecker struct{ *digestIssuer }

func (p proofChecker) CheckDigests(_ context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	p.heads++
	_, _, digest := expected(keys[0])
	return map[string]bool{keys[0]: digest == abcMD5}, nil
}

func TestSeedReplayChangedProof(t *testing.T) {
	j := &snapshotJournal{snapshotID: "seed", appendOnly: true}
	line := journalEntryLine{SnapshotFile: digestEntry(j, "file"), Verification: &journalVerification{Upload: &uploadEvidence{"B", abcMD5}}}
	p := proofChecker{&digestIssuer{t: t}}
	v := &resumeVerifier{journal: j, checker: p, seed: true, snapshotID: j.snapshotID}
	available := true
	v.nextReplay = func() (journalEntryLine, bool) {
		more := available
		available = false
		return line, more
	}
	if err := v.startNextWindow(t.Context()); err != nil || v.prefetch == nil {
		t.Fatalf("prefetch: %v", err)
	}
	<-v.prefetch.done
	j.current = &line
	line.Verification.Upload.Digest = base64.StdEncoding.EncodeToString(make([]byte, md5.Size))
	if match, err := v.metadataMatch(t.Context(), line.SourcePath, line.SnapshotFile); err != nil || match || p.heads != 2 {
		t.Fatalf("changed proof: match=%v err=%v calls=%d", match, err, p.heads)
	}
}
