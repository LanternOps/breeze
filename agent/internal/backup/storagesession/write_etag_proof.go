package storagesession

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"hash"
	"sync"
	"time"
)

// Most stores answer a plain PUT with the MD5 of the bytes they received. When
// that equals the MD5 of the bytes sent, the store has confirmed exactly this
// upload, and a later job can ask for the same value by HEAD, a batch of objects
// per call, instead of reading every object back.
//
// This needs no signed digest and no second read of the source: the MD5 is taken
// from the bytes as they are sent. It is not the enforcement a seed relies on
// (see EnableDigests), where the store has to refuse wrong bytes, so it is
// reported only while digests are off.
//
// Not every store does this (an object encrypted with a customer key has another
// ETag), and a store could answer HEAD differently from PUT. So the first
// confirmed upload of a session is asked about once by HEAD, and nothing is
// reported before that agreed.
type etagProof struct {
	mu       sync.Mutex
	proven   bool
	checking bool
	failures int
}

const (
	// maxETagProofFailures is how many uploads may contradict the scheme
	// before the session stops computing the digest.
	maxETagProofFailures = 3
	etagProofTimeout     = 15 * time.Second
)

// beginETagProof makes body compute the MD5 of the upload when the caller wants
// a receipt and the store may give one. It returns nil otherwise.
func (p *WriteProvider) beginETagProof(ctx context.Context, body *hashingReader) hash.Hash {
	if fn, _ := ctx.Value(evidenceKey{}).(func(string, string)); fn == nil || !p.CanHead() || p.DigestsEnabled() {
		return nil
	}
	p.etagProof.mu.Lock()
	defer p.etagProof.mu.Unlock()
	if !p.etagProof.proven && p.etagProof.failures >= maxETagProofFailures {
		return nil
	}
	body.also = md5.New()
	return body.also
}

// finishETagProof reports the receipt of a completed PUT that etag confirms. An
// upload is never worse off for the lack of one.
func (p *WriteProvider) finishETagProof(ctx context.Context, key string, size int64, sum hash.Hash, etag string) {
	if sum == nil {
		return
	}
	digest := base64.StdEncoding.EncodeToString(sum.Sum(nil))
	s := &p.etagProof
	s.mu.Lock()
	if !(recoveryHead{size: size, etag: etag}).matches(size, "B", digest) {
		s.failures++
		s.mu.Unlock()
		return
	}
	proven, check := s.proven, !s.proven && !s.checking
	if check {
		s.checking = true
	}
	s.mu.Unlock()
	if check {
		headCtx, cancel := context.WithTimeout(ctx, etagProofTimeout)
		same, err := p.matchesDigest(headCtx, key, size, "B", digest, false)
		cancel()
		proven = same && err == nil
		s.mu.Lock()
		s.checking = false
		if proven {
			s.proven = true
		} else {
			s.failures++
		}
		s.mu.Unlock()
	}
	if proven {
		reportEvidence(ctx, "B", digest)
	}
}
