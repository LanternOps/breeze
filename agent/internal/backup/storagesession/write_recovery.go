package storagesession

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"os"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type recoveryHead struct {
	size           int64
	checksum, etag string
}

// PrepareRecovery replaces one drained window. HEAD precedes URL planning,
// but only an admitted worker may open a source or consume a result.
func (p *WriteProvider) PrepareRecovery(ctx context.Context, keys []string) error {
	p.mu.Lock()
	p.recovery = nil
	tier := p.singleTier
	p.mu.Unlock()
	if !p.CanHead() || len(keys) == 0 {
		return nil
	}
	heads := make(map[string]recoveryHead, len(keys))
	_, err := p.checkHeads(ctx, keys, nil, true, true, heads)
	if err != nil {
		return err
	}
	var reads []string
	for _, key := range keys {
		h, ok := heads[key]
		if !ok {
			continue
		}
		if h.size > p.singlePutMax {
			delete(heads, key)
			continue
		}
		if tier == "" && !h.fullChecksum() {
			reads = append(reads, key)
		}
	}
	if len(reads) > 0 {
		p.PrepareDownloads(reads)
	}
	p.mu.Lock()
	p.recovery = heads
	p.mu.Unlock()
	return nil
}

func (h recoveryHead) fullChecksum() bool {
	raw, err := base64.StdEncoding.Strict().DecodeString(h.checksum)
	return err == nil && len(raw) == sha256.Size && base64.StdEncoding.EncodeToString(raw) == h.checksum
}

// Ordinary backups have no ETag probe. Preserve their SHA-256 proof by
// reading the object back when HEAD supplies no whole-object checksum.
func (p *WriteProvider) recoverUpload(ctx context.Context, local, key, tier string, h recoveryHead) (providers.UploadDigest, bool, error) {
	if tier == "" && !h.fullChecksum() {
		return p.existingMatchesSource(ctx, local, key)
	}
	f, err := os.Open(local)
	if err != nil {
		return providers.UploadDigest{}, false, err
	}
	defer func() { _ = f.Close() }()
	r := writeRequest{Size: &h.size}
	d, err := r.bind(ctx, f, tier, false)
	if err != nil {
		return d, false, err
	}
	info, err := f.Stat()
	if err != nil || info.Size() != h.size {
		return d, false, err
	}
	sum := r.SHA256
	proofTier := tier
	if tier == "B" {
		sum = r.MD5
	}
	if tier == "" {
		proofTier = "A"
	}
	match := h.matches(d.Size, proofTier, sum)
	if match && tier != "" {
		reportEvidence(ctx, tier, sum)
	}
	return d, match, nil
}

type recoveryKey struct{}

func (p *WriteProvider) WithRecoveryEvidence(ctx context.Context, report func(string)) context.Context {
	return context.WithValue(ctx, recoveryKey{}, report)
}
