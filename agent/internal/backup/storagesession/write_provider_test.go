package storagesession

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func objKey(rest string) string { return "snapshots/" + testWriteSnapshotID + "/" + rest }

func TestNewWriteProviderRefusesReadSession(t *testing.T) {
	b := newFakeWriteBackend(t)
	d := testWriteDescriptor(b, time.Now())
	d.Scope = ""
	d.SnapshotID = ""
	creds := Credentials{AgentID: testAgentID, AgentToken: testAgentToken, ControlPlaneOrigins: []string{b.control.URL}}
	if p, err := NewWriteProvider(context.Background(), d, creds, Options{ControlClient: b.control.Client()}); err == nil {
		p.Close()
		t.Fatal("write provider accepted a read session")
	}
}

func TestWriteProviderSmallPut(t *testing.T) {
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.conditional = true })
	p := newTestWriteProvider(t, b, Options{})
	if p.SnapshotID() != testWriteSnapshotID {
		t.Fatalf("SnapshotID = %q", p.SnapshotID())
	}
	data := patternBytes(4096)
	src := writeTempData(t, data)
	d, err := p.UploadWithDigest(context.Background(), src, objKey("files/a.bin"))
	if err != nil {
		t.Fatalf("UploadWithDigest: %v", err)
	}
	if d.Size != int64(len(data)) || d.SHA256 != digestHex(data) {
		t.Fatalf("digest = %+v, want %d/%s", d, len(data), digestHex(data))
	}
	stored, ok := b.object(objKey("files/a.bin"))
	if !ok || string(stored) != string(data) {
		t.Fatal("stored object differs from the source")
	}
	for _, r := range b.storageRequests() {
		if r.Header.Get(SessionHeader) != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Fatalf("storage request carried a credential header: %v", r.Header)
		}
		if r.Method == http.MethodPut && r.Header.Get("If-None-Match") != "*" {
			t.Fatalf("PUT without the create-only condition: %v", r.Header)
		}
		if r.Method == http.MethodPut && r.ContentLength != int64(len(data)) {
			t.Fatalf("PUT content length %d, want %d", r.ContentLength, len(data))
		}
	}
	calls := b.callsFor("objects:resolve")
	if len(calls) != 1 || calls[0].headers.Get(SessionHeader) != testSessionToken || calls[0].headers.Get("Authorization") != "Bearer "+testAgentToken {
		t.Fatalf("resolve calls = %+v", calls)
	}
}

func TestWriteProviderMultipart(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	p.singlePutMax = 4 << 10
	p.partSize = 3 << 10
	p.minPartSize = 1 << 10
	data := patternBytes(10<<10 + 17)
	src := writeTempData(t, data)
	d, err := p.UploadWithDigest(context.Background(), src, objKey("files/big.bin"))
	if err != nil {
		t.Fatalf("UploadWithDigest: %v", err)
	}
	if d.Size != int64(len(data)) || d.SHA256 != digestHex(data) {
		t.Fatalf("digest = %+v", d)
	}
	stored, ok := b.object(objKey("files/big.bin"))
	if !ok || string(stored) != string(data) {
		t.Fatalf("stored object differs (ok=%v len=%d)", ok, len(stored))
	}
	if n := len(b.callsFor("multipart:create")); n != 1 {
		t.Fatalf("multipart:create calls = %d", n)
	}
	complete := b.callsFor("multipart:complete")
	if len(complete) != 1 {
		t.Fatalf("multipart:complete calls = %d", len(complete))
	}
	if parts := complete[0].body["parts"].([]any); len(parts) != 4 {
		t.Fatalf("completed with %d parts, want 4", len(parts))
	}
}

func TestWriteProviderMultipartPartFailureAborts(t *testing.T) {
	noSleep(t)
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) {
		b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/part" && r.URL.Query().Get("n") == "2" {
				http.Error(w, "InvalidRequest", http.StatusBadRequest)
				return true
			}
			return false
		}
	})
	p := newTestWriteProvider(t, b, Options{})
	p.singlePutMax = 1 << 10
	p.partSize = 2 << 10
	p.minPartSize = 1 << 10
	src := writeTempData(t, patternBytes(7<<10))
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/big.bin")); err == nil {
		t.Fatal("multipart upload succeeded despite a failed part")
	}
	if n := len(b.callsFor("multipart:abort")); n != 1 {
		t.Fatalf("multipart:abort calls = %d, want 1", n)
	}
	if n := b.openUploads(); n != 0 {
		t.Fatalf("%d multipart uploads left open", n)
	}
	if n := len(b.callsFor("multipart:complete")); n != 0 {
		t.Fatalf("multipart:complete called %d times after a failed part", n)
	}
	if _, ok := b.object(objKey("files/big.bin")); ok {
		t.Fatal("object stored despite the failure")
	}
}

func TestWriteProviderRequiresPlannedEncryption(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	p.SetServerSideEncryption("AES256", "")
	src := writeTempData(t, []byte("hello"))
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err == nil || !strings.Contains(err.Error(), "encryption") {
		t.Fatalf("upload without the planned encryption header: %v", err)
	}
	if len(b.storageRequests()) != 0 {
		t.Fatal("storage was contacted for an upload lacking the planned encryption")
	}
	b.set(func(b *fakeWriteBackend) { b.sse = map[string]string{"x-amz-server-side-encryption": "AES256"} })
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err != nil {
		t.Fatalf("upload with the planned encryption: %v", err)
	}
	p.SetServerSideEncryption("aws:kms", "key-1")
	b.set(func(b *fakeWriteBackend) {
		b.sse = map[string]string{"x-amz-server-side-encryption": "aws:kms", "x-amz-server-side-encryption-aws-kms-key-id": "key-2"}
	})
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/b")); err == nil {
		t.Fatal("upload with a different KMS key accepted")
	}
}

func TestWriteProviderDoesNotFollowStorageRedirects(t *testing.T) {
	noSleep(t)
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) {
		b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method == http.MethodPut {
				w.Header().Set("Location", "https://elsewhere.example/put")
				w.WriteHeader(http.StatusTemporaryRedirect)
				return true
			}
			return false
		}
	})
	p := newTestWriteProvider(t, b, Options{})
	src := writeTempData(t, []byte("hello"))
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err == nil || !strings.Contains(err.Error(), "redirect") {
		t.Fatalf("redirected PUT: %v", err)
	}
}

func TestWriteProviderRefusesKeysOutsideItsSnapshot(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	src := writeTempData(t, []byte("x"))
	for _, key := range []string{
		"snapshots/snapshot-20260101T000000Z-aaaaaaaaaaaaaaaaaaaaaaaa/files/a",
		"snapshots/" + testWriteSnapshotID + "/../other/a",
		"other/" + testWriteSnapshotID + "/a",
		"snapshots/" + testWriteSnapshotID,
	} {
		if _, err := p.UploadWithDigest(context.Background(), src, key); err == nil {
			t.Fatalf("upload to %q accepted", key)
		}
		if err := p.Delete(key); err == nil {
			t.Fatalf("delete of %q accepted", key)
		}
	}
	if _, err := p.List("snapshots/"); err == nil {
		t.Fatal("listing outside the snapshot accepted")
	}
	if len(b.callsFor("objects:resolve"))+len(b.callsFor("objects:delete"))+len(b.callsFor("objects:list")) != 0 {
		t.Fatal("control plane contacted for a key outside the snapshot")
	}
}

func TestWriteProviderConditionalPutOfExistingObject(t *testing.T) {
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.conditional = true })
	p := newTestWriteProvider(t, b, Options{})
	data := []byte("same bytes")
	src := writeTempData(t, data)

	// Already stored with the same bytes: success, no delete.
	b.put(objKey("files/same"), data)
	d, err := p.UploadWithDigest(context.Background(), src, objKey("files/same"))
	if err != nil || d.SHA256 != digestHex(data) {
		t.Fatalf("same-bytes upload: %+v %v", d, err)
	}
	if n := len(b.callsFor("objects:delete")); n != 0 {
		t.Fatalf("deleted an object holding the same bytes (%d calls)", n)
	}

	// Stored with other bytes (an earlier attempt of this snapshot): the
	// stale object is removed and the upload goes through.
	b.put(objKey("files/stale"), []byte("older content"))
	d, err = p.UploadWithDigest(context.Background(), src, objKey("files/stale"))
	if err != nil || d.SHA256 != digestHex(data) {
		t.Fatalf("stale-object upload: %+v %v", d, err)
	}
	stored, _ := b.object(objKey("files/stale"))
	if string(stored) != string(data) {
		t.Fatalf("stored = %q", stored)
	}
}

func TestWriteProviderResume(t *testing.T) {
	const journalID = "snapshot-20261127T090000Z-fedcba9876543210fedcba98"
	answer := func(mode string, status int, code string) func(op string, body map[string]any, w http.ResponseWriter) bool {
		return func(op string, body map[string]any, w http.ResponseWriter) bool {
			if op != "snapshot:resume" {
				return false
			}
			if status != 200 {
				writeJSON(w, status, map[string]string{"code": code, "error": code})
				return true
			}
			writeJSON(w, 200, map[string]string{"snapshotId": body["snapshotId"].(string), "mode": mode})
			return true
		}
	}

	t.Run("write", func(t *testing.T) {
		b := newFakeWriteBackend(t)
		b.set(func(b *fakeWriteBackend) { b.controlHook = answer("write", 200, "") })
		p := newTestWriteProvider(t, b, Options{})
		mode, err := p.ResumeSnapshot(context.Background(), journalID)
		if err != nil || mode != providers.ResumeWrite {
			t.Fatalf("resume = %v %v", mode, err)
		}
		if p.SnapshotID() != journalID {
			t.Fatalf("SnapshotID = %q after resume", p.SnapshotID())
		}
		if got := b.callsFor("snapshot:resume"); len(got) != 1 || got[0].body["snapshotId"] != journalID {
			t.Fatalf("resume calls = %+v", got)
		}
		if _, err := p.ResumeSnapshot(context.Background(), journalID); err != nil {
			t.Fatalf("resuming the id already owned: %v", err)
		}
		if len(b.callsFor("snapshot:resume")) != 1 {
			t.Fatal("a second resume reached the server")
		}
	})

	t.Run("read-only completion", func(t *testing.T) {
		b := newFakeWriteBackend(t)
		b.set(func(b *fakeWriteBackend) { b.controlHook = answer("read_only_completion", 200, "") })
		p := newTestWriteProvider(t, b, Options{})
		mode, err := p.ResumeSnapshot(context.Background(), journalID)
		if err != nil || mode != providers.ResumeReadOnlyCompletion {
			t.Fatalf("resume = %v %v", mode, err)
		}
		src := writeTempData(t, []byte("x"))
		key := "snapshots/" + journalID + "/files/a"
		if _, err := p.UploadWithDigest(context.Background(), src, key); err == nil {
			t.Fatal("upload after a read-only resume accepted")
		}
		if err := p.Delete(key); err == nil {
			t.Fatal("delete after a read-only resume accepted")
		}
	})

	t.Run("not resumable", func(t *testing.T) {
		b := newFakeWriteBackend(t)
		p := newTestWriteProvider(t, b, Options{})
		_, err := p.ResumeSnapshot(context.Background(), journalID)
		if !errors.Is(err, providers.ErrSnapshotNotResumable) {
			t.Fatalf("resume err = %v", err)
		}
		if p.SnapshotID() != testWriteSnapshotID {
			t.Fatal("snapshot id changed after a refused resume")
		}
	})

	t.Run("previous writer active, then free", func(t *testing.T) {
		waits := noSleep(t)
		b := newFakeWriteBackend(t)
		calls := 0
		b.set(func(b *fakeWriteBackend) {
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op != "snapshot:resume" {
					return false
				}
				calls++
				if calls < 3 {
					w.Header().Set("Retry-After", "7")
					writeJSON(w, 409, map[string]string{"code": "previous_writer_active"})
					return true
				}
				writeJSON(w, 200, map[string]string{"snapshotId": journalID, "mode": "write"})
				return true
			}
		})
		p := newTestWriteProvider(t, b, Options{})
		if mode, err := p.ResumeSnapshot(context.Background(), journalID); err != nil || mode != providers.ResumeWrite {
			t.Fatalf("resume = %v %v", mode, err)
		}
		if len(*waits) != 2 || (*waits)[0] != 7*time.Second {
			t.Fatalf("waits = %v", *waits)
		}
	})

	t.Run("previous writer active past the bound", func(t *testing.T) {
		noSleep(t)
		b := newFakeWriteBackend(t)
		b.set(func(b *fakeWriteBackend) { b.controlHook = answer("", 409, "previous_writer_active") })
		p := newTestWriteProvider(t, b, Options{})
		_, err := p.ResumeSnapshot(context.Background(), journalID)
		if !errors.Is(err, providers.ErrPreviousWriterActive) {
			t.Fatalf("resume err = %v", err)
		}
		if p.SnapshotID() != testWriteSnapshotID {
			t.Fatal("snapshot id changed")
		}
	})

	t.Run("resume after an upload is refused locally", func(t *testing.T) {
		b := newFakeWriteBackend(t)
		p := newTestWriteProvider(t, b, Options{})
		if _, err := p.UploadWithDigest(context.Background(), writeTempData(t, []byte("x")), objKey("files/a")); err != nil {
			t.Fatal(err)
		}
		if _, err := p.ResumeSnapshot(context.Background(), journalID); !errors.Is(err, providers.ErrSnapshotNotResumable) {
			t.Fatalf("resume after an upload = %v", err)
		}
		if len(b.callsFor("snapshot:resume")) != 0 {
			t.Fatal("resume after an upload reached the server")
		}
	})

	t.Run("malformed journal id", func(t *testing.T) {
		b := newFakeWriteBackend(t)
		p := newTestWriteProvider(t, b, Options{})
		if _, err := p.ResumeSnapshot(context.Background(), "../x"); !errors.Is(err, providers.ErrSnapshotNotResumable) {
			t.Fatalf("resume of a malformed id = %v", err)
		}
	})
}

func TestWriteProviderUploadDoesNotWaitForAnEarlierWriter(t *testing.T) {
	waits := noSleep(t)
	b := newFakeWriteBackend(t)
	busy := true
	b.set(func(b *fakeWriteBackend) {
		b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
			if op == "objects:resolve" && busy {
				w.Header().Set("Retry-After", "42")
				writeJSON(w, 409, map[string]string{"code": "previous_writer_active"})
				return true
			}
			return false
		}
	})
	p := newTestWriteProvider(t, b, Options{})
	src := writeTempData(t, []byte("x"))
	// The upload answers at once, so its caller can wait outside the file's
	// own deadline.
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); !errors.Is(err, providers.ErrPreviousWriterActive) {
		t.Fatalf("upload during an earlier writer's fence = %v", err)
	}
	if len(*waits) != 0 {
		t.Fatalf("the upload itself waited: %v", *waits)
	}
	calls := 0
	b.set(func(b *fakeWriteBackend) {
		b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
			if op == "objects:resolve" {
				calls++
				if calls == 1 {
					w.Header().Set("Retry-After", "42")
					writeJSON(w, 409, map[string]string{"code": "previous_writer_active"})
					return true
				}
			}
			return false
		}
	})
	if err := p.AwaitWriteAccess(context.Background()); err != nil {
		t.Fatalf("AwaitWriteAccess: %v", err)
	}
	if len(*waits) != 1 || (*waits)[0] != 42*time.Second {
		t.Fatalf("waits = %v", *waits)
	}
	if _, err := p.UploadWithDigest(context.Background(), src, objKey("files/a")); err != nil {
		t.Fatalf("upload after the fence cleared: %v", err)
	}
}

func TestWriteProviderStoredObjectDigestAndDownload(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{})
	data := patternBytes(3000)
	b.put(objKey("files/a"), data)
	d, err := p.StoredObjectDigest(context.Background(), objKey("files/a"))
	if err != nil || d.SHA256 != digestHex(data) || d.Size != 3000 {
		t.Fatalf("StoredObjectDigest = %+v %v", d, err)
	}
	if _, err := p.StoredObjectDigest(context.Background(), objKey("files/missing")); !errors.Is(err, providers.ErrObjectNotFound) {
		t.Fatalf("missing object = %v", err)
	}
	dst := filepath.Join(t.TempDir(), "out")
	if err := p.Download(objKey("files/a"), dst); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(dst)
	if string(got) != string(data) {
		t.Fatal("downloaded bytes differ")
	}
}

func TestWriteProviderListAndDelete(t *testing.T) {
	b := newFakeWriteBackend(t)
	b.set(func(b *fakeWriteBackend) { b.listPage = 2 })
	p := newTestWriteProvider(t, b, Options{})
	for _, k := range []string{"files/a", "files/b", "files/c", "manifest.json", "upload.lease"} {
		b.put(objKey(k), []byte(k))
	}
	all, err := p.List("snapshots/" + testWriteSnapshotID)
	if err != nil || len(all) != 5 {
		t.Fatalf("List = %v %v", all, err)
	}
	files, err := p.List(objKey("files"))
	if err != nil || len(files) != 3 {
		t.Fatalf("List files = %v %v", files, err)
	}
	for _, c := range b.callsFor("objects:list") {
		if prefix := c.body["prefix"].(string); !strings.HasSuffix(prefix, "/") {
			t.Fatalf("list prefix %q is not slash-terminated", prefix)
		}
	}
	if err := p.Delete(objKey("upload.lease")); err != nil {
		t.Fatal(err)
	}
	if _, ok := b.object(objKey("upload.lease")); ok {
		t.Fatal("lease not deleted")
	}
	b.set(func(b *fakeWriteBackend) {
		b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
			if op == "objects:delete" {
				writeJSON(w, 200, map[string]any{"deleted": []string{}, "denied": []map[string]string{{"key": objKey("manifest.json"), "code": "reservation_sealed"}}, "failed": []any{}})
				return true
			}
			return false
		}
	})
	if err := p.Delete(objKey("manifest.json")); err == nil || !strings.Contains(err.Error(), "reservation_sealed") {
		t.Fatalf("denied delete = %v", err)
	}
}

func TestWriteProviderIdentity(t *testing.T) {
	b := newFakeWriteBackend(t)
	p := newTestWriteProvider(t, b, Options{IdentityHint: "cfg-1"})
	if got := p.BackupIdentity(); got != "s3-session|cfg-1" {
		t.Fatalf("BackupIdentity = %q", got)
	}
	var _ providers.JournalIdentity = p
	var _ providers.DigestUploader = p
	var _ providers.SnapshotIDIssuer = p
	var _ providers.StoredObjectDigester = p
	var _ providers.ContextDownloader = p
}

// TestWriteProviderRestartsStalledUploadOnFreshURL runs on the fake idle
// clock (#8500). With a real 100ms watchdog, a retry that took longer than
// 100ms on a loaded -race runner was itself cut off as a stall, so the resolve
// count came up 3 instead of 2. The watchdog now fires only when the test
// advances virtual time, and it advances once, after storage has received the
// whole first PUT body (so the client's progress reset for it has landed).
// The retry is held on purpose for longer than the idle window: a regression
// to wall-clock timing fails here every run instead of flaking.
func TestWriteProviderRestartsStalledUploadOnFreshURL(t *testing.T) {
	const (
		idle      = 100 * time.Millisecond
		slowRetry = 300 * time.Millisecond // longer than idle
	)
	clock := installFakeIdleClock(t)
	b := newFakeWriteBackend(t)
	var puts atomic.Int32
	firstSeen := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	b.set(func(b *fakeWriteBackend) {
		b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != http.MethodPut {
				return false
			}
			switch puts.Add(1) {
			case 1:
				// Take the whole body first: the client touches the idle
				// timer as it reads each chunk, before it sends it, so
				// once storage holds every byte that touch has happened.
				_, _ = io.Copy(io.Discard, r.Body)
				close(firstSeen)
				blockUntilCancelled(r, release)
				return true
			case 2:
				select { // the retry is slow; on the fake clock that is fine
				case <-time.After(slowRetry):
				case <-r.Context().Done():
					return true
				}
			}
			return false
		}
	})
	p := newTestWriteProvider(t, b, Options{StorageIdleTimeout: idle})
	data := []byte("payload")
	src := writeTempData(t, data)
	type result struct {
		d   providers.UploadDigest
		err error
	}
	resCh := make(chan result, 1)
	go func() {
		d, err := p.UploadWithDigest(context.Background(), src, objKey("files/a"))
		resCh <- result{d, err}
	}()

	select {
	case <-firstSeen:
	case res := <-resCh:
		t.Fatalf("upload returned before the first PUT reached storage: %+v %v", res.d, res.err)
	case <-time.After(30 * time.Second): // hang guard only
		t.Fatal("timed out waiting for the first PUT to reach storage")
	}
	clock.Advance(idle)

	var res result
	select {
	case res = <-resCh:
	case <-time.After(30 * time.Second): // hang guard only
		t.Fatal("timed out waiting for the upload to return")
	}
	if res.err != nil || res.d.SHA256 != digestHex(data) {
		t.Fatalf("upload after a stall: %+v %v", res.d, res.err)
	}
	// Two PUTs proves the slow retry was actually made (and was not cut off).
	if got := puts.Load(); got != 2 {
		t.Fatalf("storage PUTs = %d, want 2 (the stalled one, then the slow retry)", got)
	}
	if n := len(b.callsFor("objects:resolve")); n != 2 {
		t.Fatalf("resolve calls = %d, want a fresh URL after the stall", n)
	}
}

type writerWaitTransport struct{ calls int }

func (tr *writerWaitTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	defer func() { _ = r.Body.Close() }()
	w := httptest.NewRecorder()
	tr.calls++
	if tr.calls == 1 {
		w.Header().Set("Retry-After", "125")
		writeJSON(w, 409, map[string]string{"code": "previous_writer_active"})
	} else {
		writeJSON(w, 200, map[string]string{"mode": "write"})
	}
	return w.Result(), nil
}

func TestWriteProviderReportsWriterWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		original := retrySleep
		defer func() { retrySleep = original }()
		var waits []time.Duration
		retrySleep = func(ctx context.Context, d time.Duration) error { waits = append(waits, d); return original(ctx, d) }
		var logs strings.Builder
		old := slog.Default()
		slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
		t.Cleanup(func() { slog.SetDefault(old) })
		p := &WriteProvider{sessionControl: &sessionControl{
			desc: &Descriptor{baseURL: &url.URL{Scheme: "https"}, deadline: time.Now().Add(time.Hour)},
			now:  time.Now, control: &http.Client{Transport: &writerWaitTransport{}},
		}}
		var progress []string
		if hook, ok := any(p).(interface{ SetWriterWaitProgress(func(string)) }); ok {
			hook.SetWriterWaitProgress(func(s string) { progress = append(progress, s) })
		}
		if err := p.call(context.Background(), "snapshot:resume", nil, nil); err != nil {
			t.Fatal(err)
		}
		const message = "waiting for the previous backup run's session to end"
		if strings.Count(logs.String(), message) != 3 || !strings.Contains(logs.String(), "until=") || strings.Count(logs.String(), "access granted") != 1 {
			t.Fatalf("writer wait logs = %q", logs.String())
		}
		if len(progress) != 4 || progress[0] != message || progress[1] != message || progress[2] != message || progress[3] != "" {
			t.Fatalf("progress = %q", progress)
		}
		if len(waits) != 1 || waits[0] != 125*time.Second {
			t.Fatal(waits)
		}
	})
}

type sessionRoundTrip func(*http.Request) (*http.Response, error)

func (f sessionRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) {
	defer func() { _ = r.Body.Close() }()
	return f(r)
}
func transportWriter(tr http.RoundTripper) *WriteProvider {
	return &WriteProvider{sessionControl: &sessionControl{base: context.Background(), desc: &Descriptor{baseURL: &url.URL{Scheme: "https"}, deadline: time.Now().Add(time.Hour), Scope: ScopeSnapshotWrite}, now: time.Now, control: &http.Client{Transport: tr}}}
}
func TestWriterWaitEnds(t *testing.T) {
	for _, cancelRun := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			p := transportWriter(&writerWaitTransport{})
			p.desc.deadline = time.Now().Add(time.Minute)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			want := ErrSessionUnavailable
			if cancelRun {
				time.AfterFunc(time.Second, cancel)
				want = context.Canceled
			}
			var status []string
			p.SetWriterWaitProgress(func(s string) { status = append(status, s) })
			err := p.call(ctx, "snapshot:resume", nil, nil)
			if !errors.Is(err, want) || len(status) < 2 || status[len(status)-1] != "" {
				t.Fatalf("status=%v error=%v", status, err)
			}
		})
	}
}
func TestLeaseTransportExhaustion(t *testing.T) {
	for _, renew := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			p := transportWriter(sessionRoundTrip(func(r *http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF }))
			p.canRenew = true
			p.skewKnown = true
			p.skew = time.Hour
			p.leaseExpiresAt = p.serverNow().Add(time.Minute)
			if err := p.ensureLease(t.Context()); err != nil {
				t.Fatal(err)
			}
			if err := p.call(t.Context(), "objects:resolve", nil, nil); errors.Is(err, ErrSessionUnavailable) {
				t.Fatal(err)
			}
			p.renewNotBefore = time.Time{}
			p.leaseExpiresAt = p.serverNow().Add(time.Second)
			var err error
			if renew {
				time.Sleep(time.Second)
				err = p.ensureLease(t.Context())
			} else {
				err = p.call(t.Context(), "objects:resolve", nil, nil)
			}
			if !errors.Is(err, ErrSessionUnavailable) || p.sessionLost() == nil {
				t.Fatalf("renew=%t err=%v", renew, err)
			}
		})
	}
}
func TestHeadPacing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls []time.Time
		p := transportWriter(sessionRoundTrip(func(r *http.Request) (*http.Response, error) {
			calls = append(calls, time.Now())
			w := httptest.NewRecorder()
			if len(calls) <= 2 {
				w.Header().Set("Retry-After", "1")
				writeJSON(w, 429, nil)
			} else {
				w.Header().Set("X-Breeze-Head-Objects-Per-Second", "1000")
				writeJSON(w, 200, nil)
			}
			return w.Result(), nil
		}))
		if err := p.EnableSeedBudget(0); err != nil {
			t.Fatal(err)
		}
		for range 5 {
			if err := p.call(t.Context(), "objects:head", headBody{Keys: make([]string, 100)}, nil); err != nil {
				t.Fatal(err)
			}
		}
		for i := 1; i < len(calls); i++ {
			want := 100 * time.Millisecond
			if i <= 2 {
				want = time.Duration(i) * time.Second
			}
			if got := calls[i].Sub(calls[i-1]); got != want {
				t.Errorf("delay %d=%v want %v", i, got, want)
			}
		}
		if _, left := p.SeedBudgetRemaining(); left < maxWriteObjects-300 {
			t.Errorf("remaining=%d", left)
		}
	})
}

func TestConcurrentHeadPacing(t *testing.T) {
	for _, legacy := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			sends := make(chan time.Time, 6)
			p := transportWriter(sessionRoundTrip(func(r *http.Request) (*http.Response, error) {
				sends <- time.Now()
				w := httptest.NewRecorder()
				if legacy && len(sends) == 1 {
					w.Header().Set("Retry-After", "1")
					writeJSON(w, 429, nil)
				} else {
					if !legacy {
						w.Header().Set("X-Breeze-Head-Objects-Per-Second", "1000")
					}
					writeJSON(w, 200, nil)
				}
				return w.Result(), nil
			}))
			if err := p.EnableSeedBudget(0); err != nil {
				t.Fatal(err)
			}
			call := func() error { return p.call(t.Context(), "objects:head", headBody{Keys: make([]string, 100)}, nil) }
			if err := call(); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 4)
			for range 4 {
				go func() { done <- call() }()
			}
			for range 4 {
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			}
			close(sends)
			step, charged := 100*time.Millisecond, int64(100)
			if legacy {
				step, charged = time.Second, 600
			}
			last := <-sends
			for now := range sends {
				if now.Sub(last) != step {
					t.Errorf("legacy=%v gap=%s", legacy, now.Sub(last))
				}
				last = now
			}
			if _, left := p.SeedBudgetRemaining(); left != maxWriteObjects-charged {
				t.Fatalf("legacy=%v objects left=%d", legacy, left)
			}
		})
	}
}

func TestHeadIncompleteRetry(t *testing.T) {
	for _, code := range []string{"timeout", "forbidden", "unknown", "omitted", "no_digest", "502"} {
		t.Run(code, func(t *testing.T) {
			noSleep(t)
			p, b := digestStore(t, "valid")
			key, missing := objKey("a"), objKey("b")
			b.objects[key] = []byte("abc")
			original := b.controlHook
			calls := 0
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op == "objects:head" {
					calls++
					if calls == 1 {
						if code == "502" {
							w.WriteHeader(502)
							return true
						}
						denied := []map[string]string{{"key": missing, "code": "not_found"}}
						if code == "no_digest" {
							writeJSON(w, 200, map[string]any{"denied": denied, "objects": []map[string]any{{"key": key, "size": 3}}})
							return true
						}
						if code != "omitted" {
							denied = append(denied, map[string]string{"key": key, "code": code})
						}
						writeJSON(w, 200, map[string]any{"denied": denied})
						return true
					}
					if code != "502" && len(body["keys"].([]any)) != 1 {
						t.Error("retried a missing object")
					}
				}
				return original(op, body, w)
			}
			got, err := p.CheckSeedDigests(t.Context(), []string{key, missing}, func(string) (int64, string, string) { return 3, "B", "kAFQmDzST7DWlj99KOF/cg==" })
			if match, ok := got[missing]; err != nil || calls != 2 || !got[key] || !ok || match {
				t.Fatalf("calls=%d results=%v error=%v", calls, got, err)
			}
			if code == "timeout" {
				if p.HeadTimeouts() != 1 {
					t.Error("timeout not counted")
				}
			}
		})
	}
}

func TestMultipartHeadTimeout(t *testing.T) {
	for _, kind := range []string{"single", "multipart"} {
		t.Run(kind, func(t *testing.T) {
			noSleep(t)
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests("A", "A"); err != nil {
				t.Fatal(err)
			}
			key := objKey("files/data")
			completions := 0
			if kind == "multipart" {
				p.singlePutMax = 1
				completions = 1
			}
			b.objects[key] = []byte("old")
			original := b.controlHook
			b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
				if op == "objects:head" {
					writeJSON(w, 200, map[string]any{"denied": []map[string]string{{"key": key, "code": "timeout"}}})
					return true
				}
				return original(op, body, w)
			}
			if err := p.Upload(writeTempData(t, []byte("abc")), key); err == nil || string(b.objects[key]) != "old" || len(b.callsFor("objects:delete")) != 0 || len(b.callsFor("multipart:complete")) != completions || len(b.callsFor("objects:head")) != 2 {
				t.Fatalf("stored=%q err=%v", b.objects[key], err)
			}
		})
	}
}

func TestLostDuringRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		p := transportWriter(sessionRoundTrip(func(*http.Request) (*http.Response, error) {
			calls++
			w := httptest.NewRecorder()
			if calls == 1 {
				w.WriteHeader(503)
			}
			return w.Result(), nil
		}))
		time.AfterFunc(time.Millisecond, func() { _ = p.markLost(errors.New("expired")) })
		if err := p.call(t.Context(), "objects:head", headBody{}, nil); !errors.Is(err, ErrSessionUnavailable) || calls != 1 {
			t.Fatalf("calls=%d err=%v", calls, err)
		}
	})
}

func TestHeadRateClampAndRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls []time.Time
		p := transportWriter(sessionRoundTrip(func(*http.Request) (*http.Response, error) {
			calls = append(calls, time.Now())
			w := httptest.NewRecorder()
			w.Header().Set("X-Breeze-Head-Objects-Per-Second", "2000")
			if len(calls) <= 2 {
				w.Header().Set("Retry-After", "1")
				w.Header().Set("X-Retry-After-Ms", "125")
				if len(calls) == 2 {
					w.Header().Set("X-Retry-After-Ms", "10")
				}
				w.WriteHeader(429)
			}
			return w.Result(), nil
		}))
		if err := p.EnableSeedBudget(0); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := p.call(t.Context(), "objects:head", headBody{Keys: make([]string, 100)}, nil); err != nil {
				t.Fatal(err)
			}
		}
		if calls[1].Sub(calls[0]) != 125*time.Millisecond || calls[2].Sub(calls[1]) <= 125*time.Millisecond || calls[3].Sub(calls[2]) != 100*time.Millisecond {
			t.Errorf("calls=%v", calls)
		}
		if left, objects := p.SeedBudgetRemaining(); left != maxWriteCalls-2 || objects != maxWriteObjects {
			t.Errorf("left=%d objects=%d", left, objects)
		}
	})
}

func TestProbeIncompleteHead(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:head" {
			writeJSON(w, 200, map[string]any{"denied": []map[string]any{{"key": body["keys"].([]any)[0], "code": "timeout"}}})
			return true
		}
		return original(op, body, w)
	}
	if _, _, err := p.ProbeDigests(t.Context()); err == nil || p.HeadTimeouts() != 2 {
		t.Fatalf("err=%v timeouts=%d", err, p.HeadTimeouts())
	}
}

func TestMultipartIncompleteRead(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	key := objKey("files/data")
	b.objects[key] = []byte("old")
	b.controlHook = func(op string, _ map[string]any, w http.ResponseWriter) bool {
		switch op {
		case "multipart:complete":
			w.WriteHeader(412)
		case "objects:resolve":
			w.WriteHeader(504)
		default:
			return false
		}
		return true
	}
	err := p.completeMultipart(t.Context(), key, "upload", nil, providers.UploadDigest{}, "")
	if err == nil || len(b.callsFor("objects:resolve")) < 2 || len(b.callsFor("objects:delete")) != 0 || len(b.callsFor("multipart:complete")) != 1 {
		t.Fatalf("stored=%q err=%v", b.objects[key], err)
	}
}

func TestWriterWaitDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		p := transportWriter(&writerWaitTransport{})
		var deadlines []time.Time
		if hook, ok := any(p).(interface{ SetWriterWaitDeadline(func(time.Time)) }); ok {
			hook.SetWriterWaitDeadline(func(d time.Time) { deadlines = append(deadlines, d) })
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
		defer cancel()
		want, _ := ctx.Deadline()
		if err := p.call(ctx, "snapshot:resume", nil, nil); err != nil || len(deadlines) < 2 || !deadlines[0].Equal(want) || !deadlines[len(deadlines)-1].IsZero() {
			t.Fatal(err, deadlines)
		}
	})
}

func TestManifestSegmentsCapabilityIsOptional(t *testing.T) {
	for _, offered := range []bool{false, true} {
		p := &WriteProvider{sessionControl: &sessionControl{desc: &Descriptor{Capabilities: []string{"resolve_batch", "put"}}}}
		if offered {
			p.desc.Capabilities = append(p.desc.Capabilities, "manifest_segments_v1")
		}
		if p.CanWriteManifestSegments() != offered {
			t.Fatal(offered)
		}
	}
}
