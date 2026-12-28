package storagesession

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"maps"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type recoveryHead struct {
	size           int64
	checksum, etag string
}

// PrepareRecovery merges evidence for outstanding workers. HEAD precedes URL planning,
// but only an admitted worker may open a source or consume a result.
func (p *WriteProvider) PrepareRecovery(ctx context.Context, keys []string) error {
	p.mu.Lock()
	if len(keys) == 0 {
		p.recovery = nil
		p.recoveryOrder = nil
	}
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

	for _, key := range keys {
		h, ok := heads[key]
		if !ok {
			continue
		}
		if h.size > p.singlePutMax {
			delete(heads, key)
			continue
		}
	}

	p.mu.Lock()
	// Workers consume their own entries. Bound leftovers from skipped files
	// even if no worker ever opened them. Eviction falls back to normal PUT.
	p.recoveryOrder = append(p.recoveryOrder, keys...)
	for len(p.recoveryOrder) > 1200 {
		delete(p.recovery, p.recoveryOrder[0])
		p.recoveryOrder = p.recoveryOrder[1:]
	}
	if p.recovery == nil {
		p.recovery = make(map[string]recoveryHead)
	}
	maps.Copy(p.recovery, heads)
	// Keep pending reads from the preceding window in the URL batch.
	var reads []string
	for _, key := range p.recoveryOrder {
		if h, ok := p.recovery[key]; ok && !h.usable(tier) {
			reads = append(reads, key)
		}
	}
	p.mu.Unlock()
	if len(reads) > 0 {
		p.PrepareDownloads(reads)
	}
	return nil
}

// Only the session's probed single PUT tier can establish a match by HEAD.
func (h recoveryHead) usable(tier string) bool {
	switch tier {
	case "B":
		etag := h.etag
		if len(etag) == md5.Size*2+2 && etag[0] == '"' && etag[len(etag)-1] == '"' {
			etag = etag[1 : len(etag)-1]
		}
		if len(etag) != md5.Size*2 {
			return false
		}
		_, err := hex.DecodeString(etag)
		return err == nil
	case "A":
		raw, err := base64.StdEncoding.Strict().DecodeString(h.checksum)
		return err == nil && len(raw) == sha256.Size && base64.StdEncoding.EncodeToString(raw) == h.checksum
	}
	return false
}

// Multipart completion compares the composite checksum, not a single PUT digest.
func (h recoveryHead) usableForConflict(tier, digest string) bool {
	if tier == "A" && strings.Contains(digest, "-") {
		return h.checksum != ""
	}
	return h.usable(tier)
}

func proofMethod(tier string) string {
	if tier == "B" {
		return "MD5 ETag"
	}
	return "SHA-256 checksum"
}

func canReplaceUnreadable(ctx context.Context, err error) bool {
	return ctx.Err() == nil && !seedLimit(err) && !errors.Is(err, ErrSessionUnavailable) && !errors.Is(err, providers.ErrDestinationRefused)
}

var errReusedMultipart = errors.New("stored file verified by reading it back")
var errNeedsReadBack = errors.New("reading the existing file is required to compare its contents")

func reportRecovery(ctx context.Context, method string) {
	if report, ok := ctx.Value(recoveryKey{}).(func(string)); ok {
		report(method)
	}
}

// Ordinary backups have no ETag probe. Preserve their SHA-256 proof by
// reading the object back. A seed also reads back an inconclusive HEAD.
func (p *WriteProvider) recoverUpload(ctx context.Context, local, key, tier string, h recoveryHead) (providers.UploadDigest, bool, error) {
	if !h.usable(tier) {
		return p.existingMatchesSource(ctx, local, key, tier != "")
	}
	f, err := literalpath.Open(local)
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
	if tier == "B" {
		sum = r.MD5
	}
	match := h.matches(d.Size, tier, sum)
	if match {
		reportEvidence(ctx, tier, sum)
	}
	return d, match, nil
}

type recoveryKey struct{}

func (p *WriteProvider) WithRecoveryEvidence(ctx context.Context, report func(string)) context.Context {
	return context.WithValue(ctx, recoveryKey{}, report)
}

// RecoveryHits is called before admitting workers for these keys.
func (p *WriteProvider) RecoveryHits(keys []string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, k := range keys {
		if _, ok := p.recovery[k]; ok {
			n++
		}
	}
	return n
}
