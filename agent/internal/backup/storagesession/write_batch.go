package storagesession

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Batched URL resolution for brokered writes.
//
// Every control-plane call counts against limits the device shares with its
// agent, so URLs are resolved in batches of up to the session's maxBatch:
// the next planned small files (PrepareUploads), the next parts of a
// multipart upload, the next planned downloads (PrepareDownloads). A batch
// holds only what the link is expected to use before the URLs expire — its
// bytes stay within what the measured throughput carries in batchWindow — so
// few URLs lapse unused; a lapsed or stale one is simply resolved again.

const (
	// batchWindow is how much of a URL's lifetime a batch plans to use.
	batchWindow = maxURLLifetime - urlRefreshMargin - 30*time.Second
	// initialThroughput is assumed until an upload has been measured;
	// minThroughput floors the estimate.
	initialThroughput = 1 << 20
	minThroughput     = 256 << 10
)

type urlCacheKey struct {
	method, key, uploadID string
	sha256, md5           string // Separate fields distinguish the signing tiers.
	partNumber            int
	size                  int64
}

func cacheKeyOf(r writeRequest) urlCacheKey {
	k := urlCacheKey{sha256: r.SHA256, md5: r.MD5, method: r.Method, key: r.Key, uploadID: r.UploadID, partNumber: r.PartNumber, size: -1}
	if r.Size != nil {
		k.size = *r.Size
	}
	return k
}

// batchState is guarded by WriteProvider.mu.
type batchState struct {
	conflicts  *conflictBatch
	ready      map[string]*writeRequest
	beforeHash func(string) // test hook, set before workers start
	cache      map[urlCacheKey]*resolvedWrite
	bindings   map[urlCacheKey]plannedBinding
	planning   chan struct{}
	uploads    []providers.PlannedUpload
	uploadIdx  map[string]int
	downloads  []string
	downloadIx map[string]int
	throughput float64 // bytes per second, smoothed
	// pending holds the requests a batch resolve is fetching right now,
	// each mapped to a channel closed when that resolve returns. Concurrent
	// uploads (the snapshot's upload pool) wait on it rather than resolving
	// an overlapping batch of their own (#8381).
	pending map[urlCacheKey]chan struct{}
}

// PrepareUploads implements providers.UploadPlanner: the uploads the caller
// is about to make, in order, so each PUT resolve also resolves the next
// small files' URLs.
func (p *WriteProvider) PrepareUploads(entries []providers.PlannedUpload) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.batch.ready = nil
	p.batch.bindings = nil
	p.batch.uploads = append([]providers.PlannedUpload(nil), entries...)
	p.batch.uploadIdx = make(map[string]int, len(entries))
	for i, e := range p.batch.uploads {
		if _, seen := p.batch.uploadIdx[e.Key]; !seen {
			p.batch.uploadIdx[e.Key] = i
		}
	}
}

// PrepareDownloads implements providers.DownloadPlanner for reads through
// the write session (base manifest, stored-object checks).
func (p *WriteProvider) PrepareDownloads(keys []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.batch.downloads = append([]string(nil), keys...)
	p.batch.downloadIx = make(map[string]int, len(keys))
	for i, k := range keys {
		if _, seen := p.batch.downloadIx[k]; !seen {
			p.batch.downloadIx[k] = i
		}
	}
}

// recordThroughput folds one transfer into the throughput estimate.
func (p *WriteProvider) recordThroughput(bytes int64, elapsed time.Duration) {
	if bytes < 1<<20 || elapsed <= 0 {
		return // too small to measure the link
	}
	rate := float64(bytes) / elapsed.Seconds()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.batch.throughput == 0 {
		p.batch.throughput = rate
	} else {
		p.batch.throughput = 0.7*p.batch.throughput + 0.3*rate
	}
}

func (p *WriteProvider) throughputLocked() float64 {
	t := p.batch.throughput
	if t == 0 {
		t = initialThroughput
	}
	return max(t, minThroughput)
}

// windowBytes is how many bytes a batch may plan for.
func (p *WriteProvider) windowBytes() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return int64(p.throughputLocked() * batchWindow.Seconds())
}

// usableLocked reports whether a cached URL can still carry size bytes
// before it expires.
func (p *WriteProvider) usableLocked(obj *resolvedWrite, size int64) bool {
	need := urlRefreshMargin
	if size > 0 {
		need += time.Duration(float64(size) / p.throughputLocked() * float64(time.Second))
	}
	return time.Until(obj.expiresAt) > need
}

// takeCached removes and returns a usable cached URL for req.
func (p *WriteProvider) takeCached(req writeRequest) *resolvedWrite {
	k := cacheKeyOf(req)
	p.mu.Lock()
	defer p.mu.Unlock()
	obj := p.batch.cache[k]
	if obj == nil {
		return nil
	}
	delete(p.batch.cache, k)
	if !p.usableLocked(obj, max(k.size, 0)) {
		return nil
	}
	return obj
}

// resolveWithLookahead returns a URL for req: a cached one, or one from a
// new batch of req plus extra (and, for a PUT or GET, the next planned
// uploads or downloads).
func (p *WriteProvider) resolveWithLookahead(ctx context.Context, req writeRequest, extra []writeRequest) (*resolvedWrite, error) {
	if req.Method != http.MethodGet {
		p.markWrote()
	}
	self := cacheKeyOf(req)
	for {
		if obj := p.takeCached(req); obj != nil {
			return obj, nil
		}
		p.mu.Lock()
		wait := p.batch.pending[self]
		p.mu.Unlock()
		if wait == nil {
			// A batch that resolved this URL between the cache miss above
			// and the pending check has cached it before leaving pending.
			if obj := p.takeCached(req); obj != nil {
				return obj, nil
			}
			break
		}
		// Another caller's batch is resolving this URL: take it from the
		// cache once that batch lands. If it did not land (an error, a
		// denial, or it was that caller's own request), resolve it here.
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	batch := []writeRequest{req}
	own := extra
	switch req.Method {
	case http.MethodPut:
		if req.SHA256 == "" && req.MD5 == "" {
			extra = append(extra, p.plannedUploadsAfter(ctx, req.Key, "")...)
		}
	case http.MethodGet:
		extra = append(extra, p.plannedDownloadsAfter(req.Key)...)
	}
	seen := map[urlCacheKey]bool{self: true}
	done := make(chan struct{})
	p.mu.Lock()
	if req.Method == http.MethodGet && p.batch.pending[self] != nil {
		// Readers starting together all miss the cache. The first one's batch
		// covers the others, so they wait for it instead of adding their own.
		p.mu.Unlock()
		return p.resolveWithLookahead(ctx, req, own)
	}
	for _, r := range extra {
		if len(batch) >= p.desc.MaxBatch {
			break
		}
		k := cacheKeyOf(r)
		if seen[k] {
			continue
		}
		if obj := p.batch.cache[k]; obj != nil && p.usableLocked(obj, max(k.size, 0)) {
			continue
		}
		if p.batch.pending[k] != nil {
			continue // another batch in flight is already resolving it
		}
		seen[k] = true
		batch = append(batch, r)
	}
	if p.batch.pending == nil {
		p.batch.pending = map[urlCacheKey]chan struct{}{}
	}
	for _, r := range batch {
		k := cacheKeyOf(r)
		if p.batch.pending[k] == nil {
			p.batch.pending[k] = done
		}
	}
	p.mu.Unlock()
	// Release the waiters on every return: by then the batch's URLs are in
	// the cache (or the batch failed and each waiter resolves its own).
	defer func() {
		p.mu.Lock()
		for _, r := range batch {
			if k := cacheKeyOf(r); p.batch.pending[k] == done {
				delete(p.batch.pending, k)
			}
		}
		p.mu.Unlock()
		close(done)
	}()

	requests := batch
	if req.Method == http.MethodGet {
		if err := p.paceReads(ctx, len(requests)); err != nil {
			return nil, err
		}
	}
	resolved, denied, err := p.resolveBatch(ctx, requests)
	// A renewal or a sibling can consume the last few slots. This local
	// rejection sent no request. Trim only speculative keys, retaining the
	// original batch above so every pending waiter is released.
	for len(requests) > 1 && errors.Is(err, ErrSeedObjectsLimit) {
		n := p.resolveLimit()
		if n >= len(requests) {
			break
		}
		requests = requests[:n]
		resolved, denied, err = p.resolveBatch(ctx, requests)
	}
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	if p.batch.cache == nil {
		p.batch.cache = map[urlCacheKey]*resolvedWrite{}
	}
	for k, obj := range resolved {
		if k != self {
			p.batch.cache[k] = obj
		}
	}
	p.mu.Unlock()
	if code, ok := denied[self]; ok {
		return nil, &controlError{op: "objects:resolve", status: http.StatusForbidden, code: code}
	}
	return resolved[self], nil
}

// plannedUploadsAfter builds PUT requests for the planned small files after
// key, within the batch window.
func (p *WriteProvider) plannedUploadsAfter(ctx context.Context, key, tier string) []writeRequest {
	p.mu.Lock()
	idx, ok := p.batch.uploadIdx[key]
	var next []providers.PlannedUpload
	if ok {
		start := idx + 1
		if tier != "" {
			// A pool worker may arrive ahead of earlier files. Plan the
			// same group whichever worker reaches its boundary first.
			start = idx - idx%p.desc.MaxBatch
		}
		end := min(len(p.batch.uploads), start+p.desc.MaxBatch)
		for _, e := range p.batch.uploads[start:end] {
			// Keep the entry indexed so a mismatch can resolve with peers.
			// Defer speculative signing while the worker can use a HEAD proof.
			if h, ok := p.recovery[e.Key]; ok && (tier == "" || h.usable(tier)) {
				continue
			}
			next = append(next, e)
		}
	}
	p.mu.Unlock()
	if len(next) == 0 {
		return nil
	}
	budget := p.windowBytes()
	var out []writeRequest
	var planned int64
	var seen map[string]bool
	if tier != "" {
		seen = map[string]bool{key: true}
	}
	for _, e := range next {
		if tier != "" {
			if len(out) >= p.desc.MaxBatch-1 || ctx.Err() != nil {
				break
			}
			if e.LocalPath == "" || seen[e.Key] {
				continue
			}
			seen[e.Key] = true
		}
		if !p.ownsKey(e.Key) {
			continue
		}
		info, err := literalpath.Stat(e.LocalPath)
		if err != nil || !info.Mode().IsRegular() || info.Size() > p.singlePutMax {
			continue
		}
		size := info.Size()
		if planned+size > budget {
			break
		}
		r := writeRequest{Method: http.MethodPut, Key: e.Key, Size: &size}
		if tier != "" {
			p.mu.Lock()
			// The copy above can predate a worker claiming its own path.
			// Claim under the same lock before hashing on its behalf.
			idx, exists := p.batch.uploadIdx[e.Key]
			claimed := exists && p.batch.uploads[idx].LocalPath == e.LocalPath
			if claimed {
				p.batch.uploads[idx].LocalPath = ""
				// Reserve the binding until planBinding fills it. A worker
				// finding this empty entry waits for the gate, then falls
				// back to its own file if planning failed.
				if p.batch.bindings == nil {
					p.batch.bindings = make(map[urlCacheKey]plannedBinding)
				}
				p.batch.bindings[cacheKeyOf(r)] = plannedBinding{}
			}
			p.mu.Unlock()
			if !claimed {
				continue
			}
			f, err := literalpath.Open(e.LocalPath)
			if err != nil {
				continue
			}
			ok := p.planBinding(ctx, &r, f, 0, tier)
			_ = f.Close()
			if !ok {
				continue
			}
		}
		planned += size
		out = append(out, r)
	}
	// A sibling may have retired its path to hash independently. Include
	// its signed request once ready, without waiting on a slow source.
	if tier != "" {
		p.mu.Lock()
		for _, e := range next {
			ready := p.batch.ready[e.Key]
			if ready == nil || e.Key == key || len(out) >= p.desc.MaxBatch-1 || *ready.Size > budget-planned {
				continue
			}
			out = append(out, *ready)
			planned += *ready.Size
			delete(p.batch.ready, e.Key)
		}
		p.mu.Unlock()
	}
	return out
}

func (p *WriteProvider) plannedDownloadsAfter(key string) []writeRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	idx, ok := p.batch.downloadIx[key]
	if !ok {
		return nil
	}
	end := min(len(p.batch.downloads), idx+1+p.desc.MaxBatch)
	var out []writeRequest
	for _, k := range p.batch.downloads[idx+1 : end] {
		out = append(out, writeRequest{Method: http.MethodGet, Key: k})
	}
	return out
}

// resolveBatch exchanges requests for presigned URLs in one call. Every
// request must be answered exactly once, granted or denied; anything else
// rejects the whole answer.
func (p *WriteProvider) resolveBatch(ctx context.Context, reqs []writeRequest) (map[urlCacheKey]*resolvedWrite, map[urlCacheKey]string, error) {
	var wire struct {
		Objects []struct {
			Key        string            `json:"key"`
			Method     string            `json:"method"`
			URL        string            `json:"url"`
			Headers    map[string]string `json:"headers"`
			ExpiresAt  string            `json:"expiresAt"`
			ExpiresIn  *int64            `json:"expiresIn"`
			UploadID   string            `json:"uploadId"`
			PartNumber int               `json:"partNumber"`
		} `json:"objects"`
		Denied []struct {
			Key        string `json:"key"`
			Method     string `json:"method"`
			PartNumber int    `json:"partNumber"`
			Code       string `json:"code"`
		} `json:"denied"`
	}
	var hdr http.Header
	if err := p.callWithHeader(ctx, "objects:resolve", resolveBody{Requests: reqs}, &wire, &hdr); err != nil {
		return nil, nil, err
	}
	received := time.Now()
	type ident struct {
		method, key string
		part        int
	}
	want := make(map[ident]writeRequest, len(reqs))
	for _, r := range reqs {
		want[ident{r.Method, r.Key, r.PartNumber}] = r
	}
	answered := map[ident]bool{}
	resolved := make(map[urlCacheKey]*resolvedWrite, len(wire.Objects))
	denied := map[urlCacheKey]string{}
	for _, o := range wire.Objects {
		id := ident{o.Method, o.Key, 0}
		if o.Method == "UPLOAD_PART" {
			id.part = o.PartNumber
		}
		req, ok := want[id]
		if !ok || answered[id] {
			return nil, nil, sessionErr("resolve answered an object that was not requested, or twice")
		}
		answered[id] = true
		if req.Method == "UPLOAD_PART" && o.UploadID != req.UploadID {
			return nil, nil, sessionErr("resolve answered a different multipart upload")
		}
		u, err := url.Parse(o.URL)
		if err != nil || u.Host == "" || u.User != nil || !schemeAllowed(u) {
			return nil, nil, sessionErr("resolve returned an unacceptable storage URL")
		}
		headers := http.Header{}
		for name, value := range o.Headers {
			canonical := http.CanonicalHeaderKey(strings.TrimSpace(name))
			if canonical == "" {
				return nil, nil, sessionErr("resolve returned an empty header name")
			}
			if canonical == "Content-Length" && req.Size != nil {
				if value != strconv.FormatInt(*req.Size, 10) {
					return nil, nil, sessionErr("resolve signed a content length of %q for a %d-byte object", value, *req.Size)
				}
				continue
			}
			if _, bad := forbiddenObjectHeaders[canonical]; bad {
				return nil, nil, sessionErr("resolve returned forbidden header %q", canonical)
			}
			headers.Set(canonical, value)
		}
		expiresAt, err := time.Parse(time.RFC3339, o.ExpiresAt)
		if err != nil {
			return nil, nil, sessionErr("resolve returned an object without a valid expiry")
		}
		resolved[cacheKeyOf(req)] = &resolvedWrite{url: u, headers: headers, expiresAt: localURLExpiry(received, o.ExpiresIn, hdr.Get("Date"), expiresAt)}
	}
	for _, d := range wire.Denied {
		id := ident{d.Method, d.Key, 0}
		if d.Method == "UPLOAD_PART" {
			id.part = d.PartNumber
		}
		req, ok := want[id]
		if !ok || answered[id] {
			return nil, nil, sessionErr("resolve denied an object that was not requested, or also granted it")
		}
		answered[id] = true
		denied[cacheKeyOf(req)] = d.Code
	}
	if len(answered) != len(want) {
		return nil, nil, sessionErr("resolve left a requested object unanswered")
	}
	return resolved, denied, nil
}

// A binding is the precomputed request, never a URL. The URL lookup below
// always uses the full signed identity. A changed source must still satisfy
// the original signed checksum when sent. Keep no source bytes in memory.
type plannedBinding struct {
	req    writeRequest
	digest providers.UploadDigest
	offset int64
	tier   string
}

func (p *WriteProvider) hashRange(ctx context.Context, r *writeRequest, file io.ReaderAt, offset int64, tier string, wrong bool) (providers.UploadDigest, error) {
	if p.batch.beforeHash != nil {
		p.batch.beforeHash(r.Key)
	}
	return r.bind(ctx, io.NewSectionReader(file, offset, *r.Size), tier, wrong)
}

func (p *WriteProvider) planBinding(ctx context.Context, r *writeRequest, file io.ReaderAt, offset int64, tier string) bool {
	k := cacheKeyOf(*r)
	d, err := p.hashRange(ctx, r, file, offset, tier, false)
	if err != nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.batch.bindings == nil {
		p.batch.bindings = make(map[urlCacheKey]plannedBinding)
	}
	p.batch.bindings[k] = plannedBinding{*r, d, offset, tier}
	return true
}

// Serialize small-file planning so workers don't all hash and resolve the
// same neighbors. Multipart uploads have independent upload IDs. The gate
// is released before any storage transfer.
func (p *WriteProvider) resolveBound(ctx context.Context, r *writeRequest, file io.ReaderAt, offset, total int64, tier string, wrong bool) (*resolvedWrite, providers.UploadDigest, error) {
	k := cacheKeyOf(*r)
	p.mu.Lock()
	var gate chan struct{}
	var hashOwn bool
	if idx, planned := p.batch.uploadIdx[r.Key]; planned && r.Method == http.MethodPut {
		if p.batch.planning == nil {
			p.batch.planning = make(chan struct{}, 1)
		}
		gate = p.batch.planning
		// Retire the path before unlocking so a sibling cannot hash it too.
		// A pathless plan still hashes outside the gate unless lookahead
		// explicitly claimed this request.
		_, claimed := p.batch.bindings[k]
		hashOwn = !claimed
		p.batch.uploads[idx].LocalPath = ""
	}
	p.mu.Unlock()

	var d providers.UploadDigest
	var err error
	if hashOwn {
		// Independent file hashes can run concurrently outside the planning gate.
		d, err = p.hashRange(ctx, r, file, offset, tier, wrong)
		if err != nil {
			return nil, d, err
		}
	}
	if hashOwn && !wrong {
		p.mu.Lock()
		if p.batch.ready == nil {
			p.batch.ready = make(map[string]*writeRequest)
		}
		p.batch.ready[r.Key] = r
		p.mu.Unlock()
	}
	if gate != nil {
		select {
		case gate <- struct{}{}:
			defer func() { <-gate }()
		case <-ctx.Done():
			err = ctx.Err()
		}
		if hashOwn && !wrong {
			p.mu.Lock()
			if p.batch.ready[r.Key] == r {
				delete(p.batch.ready, r.Key)
			}
			p.mu.Unlock()
		}
		if err != nil {
			return nil, d, err
		}
	}
	if !hashOwn {
		// Lookahead holds the gate through binding and URL resolution. If it
		// failed, or the source changed size, bind the current request instead.
		p.mu.Lock()
		binding, ok := p.batch.bindings[k]
		delete(p.batch.bindings, k)
		p.mu.Unlock()
		if ok && binding.req.Size != nil && binding.offset == offset && binding.tier == tier && !wrong {
			*r, d = binding.req, binding.digest
		} else {
			d, err = p.hashRange(ctx, r, file, offset, tier, wrong)
			if err != nil {
				return nil, d, err
			}
		}
	}
	obj := p.takeCached(*r)
	if obj == nil {
		var extra []writeRequest
		if gate != nil {
			extra = p.plannedUploadsAfter(ctx, r.Key, tier)
		} else if r.Method != http.MethodPut {
			next := offset + *r.Size
			parts := p.nextParts(r.Key, r.UploadID, r.PartNumber, next, total, *r.Size)
			for i := range parts {
				if !p.planBinding(ctx, &parts[i], file, next, tier) {
					break
				}
				extra = append(extra, parts[i])
				next += *parts[i].Size
			}
		}
		var err error
		obj, err = p.resolveWithLookahead(ctx, *r, extra)
		if err != nil {
			return nil, d, err
		}
	}
	if obj == nil || obj.headers.Get("X-Amz-Checksum-Sha256") != r.SHA256 || obj.headers.Get("Content-MD5") != r.MD5 {
		return nil, d, sessionErr("resolve did not sign the requested digest")
	}
	return obj, d, nil
}
