package backup

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

const (
	seedScaleRoot      = "path_0"
	seedScaleGroupSize = 500
)

// The manifest uses the walker label, independent of the absolute source root.
func seedScaleFile(i int) (string, int64) {
	group := i / seedScaleGroupSize
	dir := fmt.Sprintf("%s/g%05d/", seedScaleRoot, group) + strings.Repeat("sub/", 10-group%11)
	length := 107
	// Per hundred paths, 2×260 + 6×106 + 92×107 = 11,000 characters.
	switch i % 100 {
	case 0, 1:
		length = 260
	case 2, 3, 4, 5, 6, 7:
		length = 106
	}
	// Both replacements are one character, including on decomposing filesystems.
	letter := "a"
	if i%50 == 9 {
		letter = "界"
	}
	name := fmt.Sprintf("%s%08d", dir, i)
	name += letter + strings.Repeat("x", length-len(name)-1)
	// Sizes in bytes after scaling by 1,000. Permute the buckets so
	// long paths aren't confined to one size class.
	var size int
	switch bucket := (i*37 + i/100) % 100; {
	case bucket < 70:
		size = 1 + i%65
	case bucket < 95:
		size = 66 + (i*7919)%16712
	default:
		size = 16778 + (i*7919)%49152
	}
	return name, int64(size)
}

// Stream the base to disk. Spread unchanged files evenly, rounding down.
func seedScaleFixture(t *testing.T, root string, count, baseCount, percent int) *BaseAttestation {
	t.Helper()
	f, err := os.Create("base.json")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}()
	w := bufio.NewWriter(f)
	if _, err := fmt.Fprintf(w, `{"id":%q,"backupIdentity":%q,"files":[`, seedScaleBase, seedScaleIdentity); err != nil {
		t.Fatal(err)
	}
	enc := json.NewEncoder(w)
	var total int64
	var zeros [16778 + 49152]byte
	for i := range count {
		name, size := seedScaleFile(i)
		local := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(name, seedScaleRoot+"/")))
		if i%seedScaleGroupSize == 0 {
			if err := os.MkdirAll(filepath.Dir(local), 0755); err != nil {
				t.Fatal(err)
			}
		}
		file, err := os.Create(local)
		if err != nil {
			t.Fatal(err)
		}
		if err := errors.Join(seedScaleSparse(file, size), file.Close()); err != nil {
			t.Fatal(err)
		}
		if i < baseCount {
			if i > 0 {
				if err := w.WriteByte(','); err != nil {
					t.Fatal(err)
				}
			}
			mod := time.Unix(1700000000, 0).UTC()
			if (i+1)*percent/100 != i*percent/100 {
				info, err := os.Stat(local)
				if err != nil {
					t.Fatal(err)
				}
				mod = info.ModTime().UTC()
			} else {
				size++
			}
			total += size
			entry := SnapshotFile{
				SourcePath: local,
				BackupPath: ensureGzipExtension(path.Join(snapshotRootDir, seedScaleBase, snapshotFilesDir, name)),
				Size:       size,
				ModTime:    mod,
				Checksum:   digestBytes(zeros[:size]).SHA256,
				Mode:       0644,
			}
			if err := enc.Encode(entry); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := fmt.Fprintf(w, `],"size":%d}`, total); err != nil {
		t.Fatal(err)
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	d, err := digestLocalFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	return &BaseAttestation{ManifestKey: seedScaleBaseKey, ManifestSHA256: d.SHA256, ManifestSize: d.Size}
}

const (
	seedScaleBase     = "snapshot-00000000-0000-4000-8000-000000000001"
	seedScaleBaseKey  = snapshotRootDir + "/" + seedScaleBase + "/" + snapshotManifestKey
	seedScaleIdentity = "seed-scale"
)

// Keep the real writer's plan copy, key index and batch cache alive through
// publication. Observe only counts, including an explicit zero-upload plan.
type seedScaleProvider struct {
	*storagesession.WriteProvider
	planned, windows int
	copyBytes        atomic.Int64
	manifestBytes    atomic.Int64
}

func (p *seedScaleProvider) PrepareUploads(entries []providers.PlannedUpload) {
	p.planned += len(entries)
	p.windows++
	p.WriteProvider.PrepareUploads(entries)
}

func (p *seedScaleProvider) UploadWithDigest(ctx context.Context, local, remote string) (providers.UploadDigest, error) {
	if isManifestPath(remote) {
		info, err := os.Stat(local)
		if err != nil {
			return providers.UploadDigest{}, err
		}
		p.copyBytes.Store(info.Size())
	}
	d, err := p.WriteProvider.UploadWithDigest(ctx, local, remote)
	if err == nil && isManifestPath(remote) {
		p.manifestBytes.Store(d.Size)
	}
	return d, err
}

const seedScaleOrigin = "https://seed.invalid"

func newSeedScaleProvider(t *testing.T) *seedScaleProvider {
	t.Helper()
	expiry := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	d := &storagesession.Descriptor{
		Version:           storagesession.ProtocolVersion,
		SessionID:         "0b6f0c7e-3d2a-4f5b-9e1c-8a7d6c5b4a39",
		Token:             strings.Repeat("s", 43),
		BaseURL:           seedScaleOrigin,
		ExpiresAt:         expiry,
		Deadline:          expiry,
		Capabilities:      []string{"resolve_batch", "renew", "put", "multipart", "list", "delete", "resume"},
		MaxBatch:          100,
		Scope:             storagesession.ScopeSnapshotWrite,
		SnapshotID:        "snapshot-00000000-0000-4000-8000-000000000002",
		PartSizeBytes:     64 << 20,
		ConditionalWrites: true,
	}
	creds := storagesession.Credentials{AgentID: "agent-7c1d", AgentToken: "test", ControlPlaneOrigins: []string{seedScaleOrigin}}
	client := &http.Client{Transport: seedScaleTransport{}}
	writer, err := storagesession.NewWriteProvider(t.Context(), d, creds, storagesession.Options{
		ControlClient: client, StorageClient: client, ControlCallsPerMinute: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	return &seedScaleProvider{WriteProvider: writer}
}

// Serve the session protocol in-process without sockets. Only small control
// replies use a recorder. No requests or uploaded content survive a call.
type seedScaleTransport struct{ baseKey string }

func (tr seedScaleTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Body != nil {
		defer func() { _ = req.Body.Close() }()
	}
	w := httptest.NewRecorder()
	switch req.Method {
	case http.MethodGet:
		if req.URL.Path == "/unpublished" {
			w.WriteHeader(http.StatusNotFound)
			return w.Result(), nil
		}
		if req.URL.Path != "/base" {
			return nil, fmt.Errorf("unexpected GET %s", req.URL)
		}
		f, err := os.Open("base.json")
		if err != nil {
			return nil, err
		}
		res := w.Result()
		res.Body = f
		res.ContentLength = -1
		return res, nil
	case http.MethodPut:
		if _, err := io.Copy(io.Discard, req.Body); err != nil {
			return nil, err
		}
		w.Header().Set("ETag", `"seed"`)
		return w.Result(), nil
	case http.MethodPost:
	default:
		return nil, fmt.Errorf("unexpected method %s", req.Method)
	}
	w.Header().Set("Date", time.Now().UTC().Format(http.TimeFormat))
	var reply any = struct{}{}
	switch path.Base(req.URL.Path) {
	case "renew":
		reply = map[string]string{"expiresAt": time.Now().Add(15 * time.Minute).UTC().Format(time.RFC3339)}
	case "objects:resolve":
		var batch struct{ Requests []map[string]any }
		if err := json.NewDecoder(req.Body).Decode(&batch); err != nil {
			return nil, err
		}
		if tr.baseKey == "" {
			tr.baseKey = seedScaleBaseKey
		}
		for _, obj := range batch.Requests {
			obj["url"] = seedScaleOrigin + "/object"
			if key, ok := obj["key"].(string); ok && isManifestPath(key) {
				obj["url"] = seedScaleOrigin + "/unpublished"
				if part, ok := obj["partNumber"].(float64); ok {
					obj["url"] = fmt.Sprintf("%s/unpublished?partNumber=%.0f", seedScaleOrigin, part)
				}
			}
			if obj["key"] == tr.baseKey {
				obj["url"] = seedScaleOrigin + "/base"
			}
			obj["expiresAt"] = time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
			headers := map[string]string{}
			if size, ok := obj["size"].(float64); ok {
				headers["content-length"] = strconv.FormatInt(int64(size), 10)
			}
			if md, ok := obj["md5"].(string); ok {
				headers["content-md5"] = md
			}
			obj["headers"] = headers
		}
		reply = map[string]any{"objects": batch.Requests, "denied": []any{}}
	case "multipart:create":
		reply = map[string]string{"uploadId": "seed-manifest"}
	case "multipart:complete", "multipart:abort", "objects:delete":
	default:
		return nil, fmt.Errorf("unexpected control request %s", req.URL)
	}
	if err := json.NewEncoder(w).Encode(reply); err != nil {
		return nil, err
	}
	return w.Result(), nil
}

// Seed half the would-be uploads (rounding up) with matching evidence.
// Write lines directly so constructing the fixture never primes a file map.
func seedScaleJournal(t *testing.T, root, id string, r *seedScaleResult) {
	j, _, err := createFreshJournalWithID(testJournalPath(t, "seed.journal"), seedScaleIdentity, id)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	if r.Variant != "resumed" {
		return
	}
	proof := &journalVerification{BaseGeneration: j.baseGeneration(), VerifiedAt: time.Now().UTC(), StoredObjectCheck: storedCheckOK}
	var zeros [16778 + 49152]byte
	changed := 0
	for i := range r.Files {
		if i < r.BaseFiles && (i+1)*r.UnchangedPercent/100 != i*r.UnchangedPercent/100 {
			continue
		}
		changed++
		if changed%2 == 0 {
			continue
		}
		name, size := seedScaleFile(i)
		local := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(name, seedScaleRoot+"/")))
		info, err := os.Stat(local)
		if err != nil {
			t.Fatal(err)
		}
		entry := SnapshotFile{SourcePath: local, BackupPath: ensureGzipExtension(path.Join(snapshotRootDir, id, snapshotFilesDir, name)), Size: size, ModTime: info.ModTime().UTC(), Checksum: digestBytes(zeros[:size]).SHA256, Mode: 0644}
		if err := j.appendLine(journalEntryLine{SnapshotFile: entry, Verification: proof}); err != nil {
			t.Fatal(err)
		}
		r.Resumed++
	}
	if r.Resumed == 0 {
		t.Fatal("resumed variant requires at least one changed file")
	}
}

// Unique opaque 32-byte blobs isolate growth of the descriptor table on
// non-Windows hosts too. No OS security APIs consume these test values.
func seedScaleDescriptor(i int) []byte {
	b := make([]byte, 32)
	walkOrder.PutUint64(b[24:], uint64(i+1))
	return b
}
