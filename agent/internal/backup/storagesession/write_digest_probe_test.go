package storagesession

import (
	"net/http"
	"testing"
)

func TestDigestProbeStoreRefusal(t *testing.T) {
	for _, tc := range []struct {
		name          string
		status        int
		part          bool
		single, multi string
		wantErr       bool
	}{
		{"unsupported SHA256", 501, false, "B", "A", false},
		{"forbidden SHA256", 403, false, "B", "A", false},
		{"invalid SHA256", 400, false, "B", "A", false},
		{"unsupported multipart", 501, true, "A", "", false},
		{"forbidden multipart", 403, true, "A", "", false},
		{"temporary failure", 503, false, "", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, b := digestStore(t, "valid")
			original := b.storageHook
			refused := false
			b.storageHook = func(w http.ResponseWriter, r *http.Request) bool {
				if (r.URL.Path == "/part") == tc.part && r.Header.Get("X-Amz-Checksum-Sha256") != "" {
					if refused && !tc.wantErr {
						t.Error("retried definitive probe refusal")
					}
					refused = true
					w.WriteHeader(tc.status)
					return true
				}
				return original(w, r)
			}
			s, m, err := p.ProbeDigests(t.Context())
			if (err != nil) != tc.wantErr || s != tc.single || m != tc.multi || b.openUploads() != 0 {
				t.Fatalf("single=%q multipart=%q err=%v open=%d", s, m, err, b.openUploads())
			}
		})
	}
}

func TestDigestProbeHeadFailure(t *testing.T) {
	noSleep(t)
	p, b := digestStore(t, "valid")
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "objects:head" {
			writeJSON(w, 502, map[string]string{"code": "storage_error"})
			return true
		}
		return original(op, body, w)
	}
	if s, m, err := p.ProbeDigests(t.Context()); err == nil || s != "" || m != "" {
		t.Fatalf("cached transient result single=%q multipart=%q err=%v", s, m, err)
	}
}

func TestDigestProbeIdentityIncludesEncryption(t *testing.T) {
	p, _ := digestStore(t, "valid")
	p.SetServerSideEncryption("AES256", "")
	if p.DigestStorageIdentity() != "" {
		t.Fatal("missing storage identity must disable cache")
	}
	p.desc.StorageIdentity = "s3|https://store.example|region|bucket"
	seen := map[string]bool{}
	for _, enc := range [][2]string{{"", ""}, {"AES256", ""}, {"aws:kms", "a"}, {"aws:kms", "b"}} {
		p.SetServerSideEncryption(enc[0], enc[1])
		id := p.DigestStorageIdentity()
		if id == "" || seen[id] || p.DigestStorageIdentity() != id {
			t.Fatalf("missing, duplicate or unstable cache identity for %v", enc)
		}
		seen[id] = true
	}
}

func TestDigestProbeSessionLostOnAbort(t *testing.T) {
	p, b := digestStore(t, "valid")
	original := b.controlHook
	b.controlHook = func(op string, body map[string]any, w http.ResponseWriter) bool {
		if op == "multipart:abort" {
			writeJSON(w, http.StatusGone, map[string]string{"code": "session_revoked"})
			return true
		}
		return original(op, body, w)
	}
	if s, m, err := p.ProbeDigests(t.Context()); err == nil || s != "" || m != "" {
		t.Fatalf("session ended with cacheable tiers single=%q multipart=%q err=%v", s, m, err)
	}
}
