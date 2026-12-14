package storagesession

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"testing"
	"time"
)

func digestStore(t *testing.T, mode string) (*WriteProvider, *fakeWriteBackend) {
	t.Helper()
	b := &fakeWriteBackend{
		t: t, snapshotID: testWriteSnapshotID,
		objects:    map[string][]byte{},
		uploads:    map[string]map[int][]byte{},
		uploadKeys: map[string]string{},
		storage:    &httptest.Server{URL: "https://store.example"},
		control:    &httptest.Server{URL: "https://control.example"},
	}
	b.set(func(b *fakeWriteBackend) {
		b.conditional = true
		composites := map[string]string{}
		b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
			switch op {
			case "objects:resolve":
				var objects []any
				for _, item := range body["requests"].([]any) {
					r := item.(map[string]any)
					key := r["key"].(string)
					if !b.underReservation(key) || r["method"] == "GET" {
						t.Errorf("unexpected resolve %v", r)
					}
					h := map[string]any{}
					if s, ok := r["sha256"]; ok {
						h["x-amz-checksum-sha256"] = s
					}
					if m, ok := r["md5"]; ok {
						h["content-md5"] = m
					}
					if len(h) != 1 {
						t.Errorf("missing or conflicting digest %v", r)
					}
					u := "/put?k=" + url.QueryEscape(key)
					if r["method"] == "UPLOAD_PART" {
						u = fmt.Sprintf("/part?k=%s&u=%s&n=%.0f", url.QueryEscape(key), r["uploadId"], r["partNumber"])
					} else {
						h["if-none-match"] = "*"
					}
					if mode == "unsigned" {
						delete(h, "content-md5")
						delete(h, "x-amz-checksum-sha256")
					}
					objects = append(objects, map[string]any{"method": r["method"], "key": key, "uploadId": r["uploadId"], "partNumber": r["partNumber"], "headers": h, "url": b.storage.URL + u, "expiresAt": time.Now().Add(time.Minute)})
				}
				writeJSON(w, 200, map[string]any{"objects": objects})
				return true
			case "multipart:create":
				if body["checksumAlgorithm"] != "SHA256" {
					t.Error("unsigned multipart")
				}
			case "multipart:complete":
				b.mu.Lock()
				parts := body["parts"].([]any)
				hash := sha256.New()
				for i, item := range parts {
					part := item.(map[string]any)
					sum := sha256.Sum256(b.uploads[body["uploadId"].(string)][i+1])
					if part["sha256"] != base64.StdEncoding.EncodeToString(sum[:]) || part["partNumber"] != float64(i+1) {
						t.Errorf("bad completion part %v", part)
					}
					hash.Write(sum[:])
				}
				composites[body["key"].(string)] = fmt.Sprintf("%s-%d", base64.StdEncoding.EncodeToString(hash.Sum(nil)), len(parts))
				b.mu.Unlock()
			case "objects:head":
				b.mu.Lock()
				defer b.mu.Unlock()
				var objects, denied []any
				for _, k := range body["keys"].([]any) {
					key := k.(string)
					data, ok := b.objects[key]
					if !ok {
						denied = append(denied, map[string]any{"key": key, "code": "not_found"})
						continue
					}
					raw := sha256.Sum256(data)
					s := base64.StdEncoding.EncodeToString(raw[:])
					if c := composites[key]; c != "" {
						s = c
					}
					etag := fmt.Sprintf(`"%x"`, md5.Sum(data))
					if mode == "lie" || mode == "encrypted" || mode == "md5" {
						s = "wrong"
					}
					if mode == "encrypted" || mode == "lie" {
						etag = "opaque"
					}
					objects = append(objects, map[string]any{"key": key, "size": len(data), "sha256": s, "etag": etag})
				}
				writeJSON(w, 200, map[string]any{"objects": objects, "denied": denied})
				return true
			}
			return false
		}
		b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != "PUT" {
				t.Error("unexpected read")
				return true
			}
			data, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(data))
			a := sha256.Sum256(data)
			m := md5.Sum(data)
			if r.Header.Get("x-amz-checksum-sha256") != base64.StdEncoding.EncodeToString(a[:]) && r.Header.Get("Content-MD5") != base64.StdEncoding.EncodeToString(m[:]) && mode != "ignore" {
				code := "BadDigest"
				if mode == "unrelated" {
					code = "InvalidRequest"
				}
				http.Error(w, "<Error><Code>"+code+"</Code></Error>", 400)
				return true
			}
			return false
		}
	})
	p := memoryWriter(t, b)
	p.desc.Capabilities = append(p.desc.Capabilities, "digest_put", "head")
	return p, b
}

func TestDigestProbe(t *testing.T) {
	for _, tc := range []struct{ mode, single, multi string }{
		{"valid", "A", "A"},
		{"md5", "B", ""},
		{"ignore", "", ""},
		{"encrypted", "", ""},
		{"lie", "", ""},
		{"unrelated", "", ""},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			p, b := digestStore(t, tc.mode)
			s, m, err := p.ProbeDigests(context.Background())
			if err != nil || s != tc.single || m != tc.multi || b.openUploads() != 0 {
				t.Fatalf("got %q %q %v, open %d", s, m, err, b.openUploads())
			}
		})
	}
}

func TestDigestUploadsPreconditionFailed(t *testing.T) {
	for _, tc := range []struct {
		tier  string
		multi bool
	}{{"A", false},
		{"B", false},
		{"A", true}} {
		t.Run(fmt.Sprint(tc.tier, tc.multi), func(t *testing.T) {
			p, b := digestStore(t, "valid")
			if err := p.EnableDigests(tc.tier, "A"); err != nil {
				t.Fatal(err)
			}
			if tc.multi {
				p.singlePutMax = 4
				p.partSize = 3
				p.minPartSize = 1
			}
			key := objKey("files/data")
			data := []byte("12345678")
			src := writeTempData(t, data)
			for range 2 {
				var tier, sum string
				ctx := p.WithUploadEvidence(context.Background(), func(t, s string) { tier, sum = t, s })
				got, err := p.UploadWithDigest(ctx, src, key)
				if err != nil || got.SHA256 != digestHex(data) || tier != tc.tier || sum == "" {
					t.Fatalf("upload %v %s %s %v", got, tier, sum, err)
				}
			}
			if len(b.callsFor("objects:head")) == 0 {
				t.Fatal("412 did not use HEAD")
			}
		})
	}
}

func TestDigestRequiresCapabilitiesAndSignedHeader(t *testing.T) {
	p, b := digestStore(t, "unsigned")
	if err := p.EnableDigests("A", "A"); err != nil {
		t.Fatal(err)
	}
	if err := p.Upload(writeTempData(t, []byte("test")), objKey("files/test")); err == nil || len(b.storageRequests()) != 0 {
		t.Fatal("accepted unsigned PUT")
	}
	legacy := memoryWriter(t, b)
	if legacy.DigestCapable() || legacy.EnableDigests("A", "A") == nil {
		t.Fatal("enabled without capabilities")
	}
}

type digestTransport struct{ b *fakeWriteBackend }

func (d digestTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	b := d.b
	w := httptest.NewRecorder()
	if r.URL.Host == "store.example" {
		b.serveStorage(w, r)
	} else {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		op := path.Base(r.URL.Path)
		b.mu.Lock()
		b.calls = append(b.calls, writeCall{op: op, body: body, headers: r.Header.Clone()})
		b.mu.Unlock()
		if !b.controlHook(op, body, w) {
			b.serveControl(op, body, w)
		}
	}
	return w.Result(), nil
}
func memoryWriter(t *testing.T, b *fakeWriteBackend) *WriteProvider {
	client := &http.Client{Transport: digestTransport{b}}
	return newTestWriteProvider(t, b, Options{StorageClient: client, ControlClient: client})
}

func TestDigestHeadBatches(t *testing.T) {
	p, b := digestStore(t, "valid")
	p.desc.MaxBatch = 2
	keys := []string{objKey("a"), objKey("b"), objKey("c"), objKey("missing")}
	original := b.controlHook
	ready := make(chan struct{}, 2)
	both := make(chan struct{})
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op != "objects:head" {
			return original(op, body, w)
		}
		ready <- struct{}{}
		select {
		case <-time.After(time.Second):
			t.Error("HEAD calls were serialized")
		case <-both:
		}
		list := body["keys"].([]any)
		if len(list) != 2 {
			t.Errorf("batch size %d", len(list))
			return true
		}
		list[0], list[1] = list[1], list[0]
		return original(op, body, w)
	}
	for _, key := range keys[:3] {
		b.objects[key] = []byte(key)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	go func() {
		for range 2 {
			select {
			case <-ready:
			case <-ctx.Done():
				return
			}
		}
		close(both)
	}()
	matches, err := p.CheckDigests(ctx, keys, func(k string) (int64, string, string) {
		s := sha256.Sum256([]byte(k))
		n := int64(len(k))
		if k == keys[1] {
			n++
		}
		return n, "A", base64.StdEncoding.EncodeToString(s[:])
	})
	if err != nil || !matches[keys[0]] || matches[keys[1]] || !matches[keys[2]] || matches[keys[3]] {
		t.Fatalf("matches=%v err=%v", matches, err)
	}
}

func TestDigestLostCompletion(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	p.singlePutMax = 1
	if err := p.EnableDigests("", "A"); err != nil {
		t.Fatal(err)
	}
	original := b.controlHook
	committed := false
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op != "multipart:complete" {
			return original(op, body, w)
		}
		if !committed {
			original(op, body, w)
			b.serveControl(op, body, httptest.NewRecorder())
			committed = true
		}
		writeJSON(w, 502, map[string]string{"code": "storage_error"})
		return true
	}
	if err := p.Upload(writeTempData(t, []byte("abc")), objKey("files/ambiguous")); err != nil || len(b.callsFor("objects:head")) != 1 {
		t.Fatalf("lost multipart acknowledgement: %v", err)
	}
}

func TestDigestProbeCannotProveRejectionViaBroker(t *testing.T) {
	p, b := digestStore(t, "valid")
	original := b.controlHook
	n := 0
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:resolve" {
			n++
			if n == 2 {
				writeJSON(w, 400, map[string]string{"code": "invalid_digest"})
				return true
			}
		}
		return original(op, body, w)
	}
	if s, m, err := p.ProbeDigests(t.Context()); err == nil || s != "" || m != "" {
		t.Fatalf("broker error proved tier %q %q: %v", s, m, err)
	}
}

func TestDigestMetadataRejectsMalformedEvidence(t *testing.T) {
	p, b := digestStore(t, "valid")
	key := objKey("files/abc")
	b.objects[key] = []byte("abc")
	for _, digest := range []string{"kAFQmDzST7DWlj99KOF/cg==\n", "", "not base64"} {
		matches, err := p.CheckDigests(t.Context(), []string{key}, func(string) (int64, string, string) { return 3, "B", digest })
		if err != nil || matches[key] {
			t.Fatalf("digest %q matched or errored: %v", digest, err)
		}
	}
}

func TestDigestLostPUT(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	if err := p.EnableDigests("B", ""); err != nil {
		t.Fatal(err)
	}
	original := b.storageHook
	b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
		if original(w, r) {
			return true
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		b.mu.Lock()
		b.objects[r.URL.Query().Get("k")] = data
		b.mu.Unlock()
		w.WriteHeader(http.StatusBadGateway)
		return true
	}
	if err := p.Upload(writeTempData(t, []byte("abc")), objKey("files/lost")); err != nil || len(b.storageRequests()) != 1 || len(b.callsFor("objects:head")) != 1 {
		t.Fatalf("lost PUT: %v", err)
	}
}

func TestDigestInactiveWithoutOptIn(t *testing.T) {
	p, b := digestStore(t, "valid")
	b.controlHook = func(_ string, _ map[string]any, _ http.ResponseWriter) bool { return false }
	b.storageHook = nil
	p.singlePutMax = 4
	for _, data := range []string{"abc", "longer"} {
		if err := p.Upload(writeTempData(t, []byte(data)), objKey("files/"+data)); err != nil {
			t.Fatal(err)
		}
	}
	if len(b.callsFor("objects:head")) != 0 {
		t.Fatal("ordinary upload issued HEAD")
	}
	for _, op := range []string{"objects:resolve", "multipart:create", "multipart:complete"} {
		for _, c := range b.callsFor(op) {
			raw, _ := json.Marshal(c.body)
			for _, field := range []string{"sha256", "md5", "checksumAlgorithm"} {
				if bytes.Contains(raw, []byte(field)) {
					t.Errorf("unexpected %s in %s", field, raw)
				}
			}
		}
	}
}
