package backup

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

const checkStoreOrigin = "https://check.invalid"

// checkStore serves the storage session protocol and the object store behind it
// in process, so a test runs the real writer against a store with a delay, a
// server budget and faults.
type checkStore struct {
	delay time.Duration

	mu      sync.Mutex
	objects map[string][]byte
	etags   map[string]string // overrides the MD5 a store answers with
	// headFault answers a HEAD key itself: "timeout", "not_found", or a status
	// for the whole batch such as "502".
	headFault func(key string) string
	// getFault answers a GET with this status when it is not 0.
	getFault func(key string) int
	// endAfter ends the session once this many objects were read (0 = never).
	endAfter int
	onGet    func(key string)
	ended    bool

	// The server's object budget: a bucket that refills at rate per second.
	rate, burst float64
	available   float64
	refilled    time.Time

	gets, heads, headCalls, resolves, resolvedObjects, throttled, puts int
	active, peak                                                       int
}

func newCheckStore() *checkStore {
	return &checkStore{objects: map[string][]byte{}, etags: map[string]string{}}
}

func (s *checkStore) writer(t *testing.T, id string, callsPerMinute int) *storagesession.WriteProvider {
	t.Helper()
	expiry := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	d := &storagesession.Descriptor{
		Version: storagesession.ProtocolVersion, SessionID: "0b6f0c7e-3d2a-4f5b-9e1c-8a7d6c5b4a39",
		Token: string(bytes.Repeat([]byte("s"), 43)), BaseURL: checkStoreOrigin, ExpiresAt: expiry, Deadline: expiry,
		Capabilities: []string{"resolve_batch", "renew", "put", "multipart", "list", "delete", "resume", "digest_put", "head"},
		MaxBatch:     100, Scope: storagesession.ScopeSnapshotWrite, SnapshotID: id, PartSizeBytes: 64 << 20,
	}
	client := &http.Client{Transport: s}
	w, err := storagesession.NewWriteProvider(t.Context(), d,
		storagesession.Credentials{AgentID: "agent-7c1d", AgentToken: "test", ControlPlaneOrigins: []string{checkStoreOrigin}},
		storagesession.Options{ControlClient: client, StorageClient: client, ControlCallsPerMinute: callsPerMinute})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.Close)
	return w
}

func (s *checkStore) etag(key string) string {
	if e, ok := s.etags[key]; ok {
		return e
	}
	sum := md5.Sum(s.objects[key])
	return hex.EncodeToString(sum[:])
}

func (s *checkStore) sleep(ctx context.Context) error {
	if s.delay == 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(s.delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (s *checkStore) RoundTrip(r *http.Request) (*http.Response, error) {
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(r.Body)
		_ = r.Body.Close()
		if err != nil {
			return nil, err
		}
	}
	if r.Method == http.MethodGet {
		s.mu.Lock()
		s.active++
		s.peak = max(s.peak, s.active)
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			s.active--
			s.mu.Unlock()
		}()
	}
	// The writer renews its lease under a lock that the other calls wait for. In
	// fake time a delay there would never end: a goroutine waiting for a lock
	// keeps the clock of the bubble from moving on.
	if path.Base(r.URL.Path) != "renew" {
		if err := s.sleep(r.Context()); err != nil {
			return nil, err
		}
	}
	w := httptest.NewRecorder()
	switch r.Method {
	case http.MethodGet:
		return s.get(r, w)
	case http.MethodPut:
		key := r.URL.Query().Get("k")
		s.mu.Lock()
		s.puts++
		s.objects[key] = body
		w.Header().Set("ETag", `"`+s.etag(key)+`"`)
		s.mu.Unlock()
		return w.Result(), nil
	}
	s.control(path.Base(r.URL.Path), body, w)
	return w.Result(), nil
}

func (s *checkStore) get(r *http.Request, w *httptest.ResponseRecorder) (*http.Response, error) {
	key := r.URL.Query().Get("k")
	s.mu.Lock()
	hook := s.onGet
	s.gets++
	if s.endAfter > 0 && s.gets >= s.endAfter {
		s.ended = true
	}
	data, ok := s.objects[key]
	status := http.StatusOK
	if s.getFault != nil {
		if code := s.getFault(key); code != 0 {
			status = code
		}
	}
	s.mu.Unlock()
	if hook != nil {
		hook(key)
	}
	switch {
	case status != http.StatusOK:
		w.WriteHeader(status)
	case !ok:
		w.WriteHeader(http.StatusNotFound)
	default:
		_, _ = w.Write(data)
	}
	return w.Result(), nil
}

func (s *checkStore) control(op string, body []byte, w *httptest.ResponseRecorder) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w.Header().Set("Date", time.Now().UTC().Format(http.TimeFormat))
	if s.ended {
		w.WriteHeader(http.StatusGone)
		return
	}
	var reply any = struct{}{}
	switch op {
	case "renew":
		reply = map[string]string{"expiresAt": time.Now().Add(15 * time.Minute).UTC().Format(time.RFC3339)}
	case "objects:resolve":
		var batch struct{ Requests []map[string]any }
		_ = json.Unmarshal(body, &batch)
		if s.rate > 0 {
			now := time.Now()
			if s.refilled.IsZero() {
				s.available = s.burst
			} else {
				s.available = min(s.burst, s.available+now.Sub(s.refilled).Seconds()*s.rate)
			}
			s.refilled = now
			if float64(len(batch.Requests)) > s.available {
				s.throttled++
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			s.available -= float64(len(batch.Requests))
		}
		s.resolves++
		s.resolvedObjects += len(batch.Requests)
		for _, o := range batch.Requests {
			o["url"] = checkStoreOrigin + "/o?k=" + url.QueryEscape(o["key"].(string))
			o["expiresAt"] = time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
			headers := map[string]string{}
			if size, ok := o["size"].(float64); ok {
				headers["content-length"] = fmt.Sprintf("%.0f", size)
			}
			o["headers"] = headers
		}
		reply = map[string]any{"objects": batch.Requests, "denied": []any{}}
	case "objects:head":
		var batch struct{ Keys []string }
		_ = json.Unmarshal(body, &batch)
		s.headCalls++
		s.heads += len(batch.Keys)
		w.Header().Set("X-Breeze-Head-Objects-Per-Second", "1000")
		var objects, denied []any
		for _, k := range batch.Keys {
			fault := ""
			if s.headFault != nil {
				fault = s.headFault(k)
			}
			data, ok := s.objects[k]
			switch {
			case fault == "502":
				w.WriteHeader(http.StatusBadGateway)
				return
			case fault != "":
				denied = append(denied, map[string]string{"key": k, "code": fault})
			case !ok:
				denied = append(denied, map[string]string{"key": k, "code": "not_found"})
			default:
				objects = append(objects, map[string]any{"key": k, "size": len(data), "etag": s.etag(k)})
			}
		}
		reply = map[string]any{"objects": objects, "denied": denied}
	case "objects:delete":
	case "objects:list":
		var list struct{ Prefix string }
		_ = json.Unmarshal(body, &list)
		keys := []string{}
		for k := range s.objects {
			if strings.HasPrefix(k, list.Prefix) {
				keys = append(keys, k)
			}
		}
		reply = map[string]any{"keys": keys}
	default:
		w.WriteHeader(http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(reply)
}

// checkFixture is a snapshot an earlier job uploaded and a later job continues.
type checkFixture struct {
	dir, journal string
	id           string
	files        []backupFile
	entries      []SnapshotFile
	store        *checkStore
}

const checkFixtureID = "snapshot-00000000-0000-4000-8000-00000000c0de"

func checkContent(i, size int) []byte {
	b := bytes.Repeat([]byte{byte('a' + i%26)}, max(size, 16))
	copy(b, fmt.Sprintf("%012d", i))
	return b
}

// newCheckFixture writes n files and the journal of the job that uploaded them.
func newCheckFixture(t *testing.T, n, size int, line func(i int, e SnapshotFile, data []byte) any) *checkFixture {
	t.Helper()
	f := &checkFixture{dir: t.TempDir(), id: checkFixtureID, store: newCheckStore()}
	f.journal = filepath.Join(f.dir, "journal")
	j, _, err := createFreshJournalWithID(testJournalPath(t, f.journal), "check", f.id)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	src := filepath.Join(f.dir, "src")
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	for i := range n {
		dir := filepath.Join(src, fmt.Sprintf("%04d", i/500))
		if i%500 == 0 {
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
		}
		name := filepath.Join(dir, fmt.Sprintf("%08d", i))
		data := checkContent(i, size)
		if err := os.WriteFile(name, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(name, old, old); err != nil {
			t.Fatal(err)
		}
		snapshotPath := fmt.Sprintf("path_0/%04d/%08d", i/500, i)
		e := SnapshotFile{
			SourcePath: name, BackupPath: ensureGzipExtension(path.Join(snapshotRootDir, f.id, snapshotFilesDir, snapshotPath)),
			Size: int64(len(data)), ModTime: old, Checksum: digestBytes(data).SHA256,
		}
		f.store.objects[e.BackupPath] = data
		f.entries = append(f.entries, e)
		f.files = append(f.files, backupFile{sourcePath: name, snapshotPath: snapshotPath, size: e.Size, modTime: old})
		var l any = e
		if line != nil {
			l = line(i, e, data)
		}
		if l == nil {
			continue
		}
		if err := j.appendLine(l); err != nil {
			t.Fatal(err)
		}
	}
	j.header.VerifyStoredEntries = true
	if err := j.rewriteHeader(); err != nil {
		t.Fatal(err)
	}
	return f
}

// verifyStored says whether the next check belongs to another job than the one
// that uploaded the files.
func (f *checkFixture) verifyStored(t *testing.T, other bool) {
	t.Helper()
	j, _, err := openSnapshotJournalAt(testJournalPath(t, f.journal), "check", 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	j.header.VerifyStoredEntries = other
	if err := j.rewriteHeader(); err != nil {
		t.Fatal(err)
	}
}

// check runs the check pass of the next job. It returns which files are reused,
// in the order of f.files, and the error that ended the pass.
func (f *checkFixture) check(ctx context.Context, t *testing.T, p providers.BackupProvider, journal string, streaming bool) (reused []bool, err error) {
	t.Helper()
	w, err := openWalkSpool(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if closeErr := w.Close(); closeErr != nil {
			t.Error(closeErr)
		}
	}()
	var j *snapshotJournal
	var resumed bool
	if streaming {
		j, resumed, err = openSpoolingJournal(testJournalPath(t, journal), "check", 24*time.Hour, w, 0)
	} else {
		j, resumed, err = openSnapshotJournalAt(testJournalPath(t, journal), "check", 24*time.Hour)
	}
	if err != nil || !resumed {
		t.Fatal(resumed, err)
	}
	defer j.Abandon()
	reused = make([]bool, len(f.files))
	if !streaming {
		// The in-memory pass checks one file at a time.
		v := newResumeVerifier(j, p, j.snapshotID)
		v.prepareReadBacks(p, f.files)
		resumed := map[string]bool{}
		for _, file := range f.files {
			key := journalLookupKey(file)
			e, ok := j.Lookup(key, file.size, file.modTime)
			if !ok {
				j.clearVerification(key)
				continue
			}
			if ctx.Err() != nil {
				return reused, errBackupStopped
			}
			reuse, _, end := v.reusable(ctx, file, e)
			if end != nil {
				return reused, end
			}
			resumed[key] = resumed[key] || reuse
		}
		// A hit counts for every place the file was walked at.
		for i, file := range f.files {
			reused[i] = resumed[journalLookupKey(file)]
		}
		return reused, nil
	}
	walk := newWalkSink(w.Dir, 0)
	defer func() { _ = walk.sorted.Close() }()
	for _, file := range f.files {
		if err := walk.add(file); err != nil {
			t.Fatal(err)
		}
	}
	s, err := (streamPass{dir: w.Dir, id: j.snapshotID, provider: p, journal: j}).join(ctx, walk, nil)
	if err != nil {
		return reused, err
	}
	defer func() { _ = s.Close() }()
	index := make(map[string]int, len(f.files))
	for i, file := range f.files {
		index[file.snapshotPath] = i
	}
	err = s.each(ctx, func(_ uint64, d fileDecision) error {
		reused[index[d.file.snapshotPath]] = d.kind == slotResumed
		return nil
	})
	return reused, err
}
