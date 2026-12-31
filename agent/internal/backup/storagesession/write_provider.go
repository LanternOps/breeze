package storagesession

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/bmr"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/httputil"
)

const (
	// defaultSinglePutMax is the largest object sent as one PUT; anything
	// larger is a multipart upload (the same threshold as the S3 provider).
	defaultSinglePutMax = 100 << 20
	// maxMultipartParts is the S3 part-count limit.
	maxMultipartParts = 10_000

	// serverTransferMargin is how long past its expiry the control plane
	// still counts an issued upload URL as live (a transfer started before
	// the expiry may still be running). Every attempt here ends at the
	// URL's expiry plus urlTransferGrace, well inside it.
	serverTransferMargin = 15 * time.Minute
	// previousWriterMaxWait bounds how long one call waits for an earlier
	// writer of the same snapshot to be fenced: a URL it was issued lasts up
	// to maxURLLifetime and counts as live for serverTransferMargin more,
	// plus a minute of skew. Past that the call gives up
	// (providers.ErrPreviousWriterActive); a resume then starts afresh under
	// the issued id.
	previousWriterMaxWait = serverTransferMargin + maxURLLifetime + time.Minute
	// previousWriterDefaultWait is the wait between attempts when the
	// control plane names no Retry-After.
	previousWriterDefaultWait = 30 * time.Second

	maxListPages = 100_000
	abortTimeout = 30 * time.Second

	// maxExpiryRetries bounds how often one object or part is sent again
	// after an attempt outlasted its URL.
	maxExpiryRetries = 4
)

// urlTransferGrace is how long an upload attempt may run past its URL's
// expiry before it is abandoned and sent again on a fresh URL. The control
// plane waits out every issued URL (plus its own transfer margin, which must
// be at least this) before it treats an earlier writer as fenced, so no
// attempt may still be writing after that. A variable so tests can shorten
// it.
var urlTransferGrace = 30 * time.Second

// errURLExpired is the cancellation cause of an attempt that outlasted its
// URL (see urlTransferGrace).
var errURLExpired = errors.New("upload URL expired during the transfer")

// urlExpiredError reports an attempt abandoned because it outlasted its URL.
type urlExpiredError struct{}

func (e *urlExpiredError) Error() string {
	return "storage session: upload outlasted its URL and was abandoned"
}

// WriteProvider is a providers.BackupProvider backed by a write-scoped
// storage session: it writes only under snapshots/<SnapshotID()>/, through
// short-lived presigned PUT / UploadPart URLs, and asks the control plane to
// create, complete and abort multipart uploads, list and delete. It never
// holds a storage credential. Safe for concurrent use.
type WriteProvider struct {
	*sessionControl
	headTimeouts  atomic.Int64
	recoveryOrder []string
	recovery      map[string]recoveryHead // guarded by mu

	storage     *http.Client
	idleTimeout time.Duration
	identity    string
	configID    string

	// singlePutMax and partSize are fields so tests can reach the multipart
	// path with small files.
	singlePutMax int64
	partSize     int64
	// minPartSize is the smallest part a multipart upload shrinks to when
	// parts outlast their URLs (the S3 minimum for every part but the last).
	minPartSize int64
	// partLimit is the most parts one upload may have (the S3 limit; a field
	// so tests can reach it).
	partLimit int

	mu                        sync.Mutex
	batch                     batchState
	writerWaitProgress        func(time.Time)
	snapshotID                string
	readOnly                  bool
	resumeCalled              bool
	wrote                     bool
	sseAlgorithm              string
	sseKMSKeyID               string
	singleTier, multipartTier string

	// refusals counts the store's refusals across every store request of
	// this writer (uploads, parts, read-backs) and, past
	// destinationRefusalThreshold, fails every later one (#11765).
	refusals refusalTracker

	etagProof etagProof // see write_etag_proof.go
	readRate  readRate
}

var (
	_ providers.BackupProvider       = (*WriteProvider)(nil)
	_ providers.ContextDownloader    = (*WriteProvider)(nil)
	_ providers.DigestUploader       = (*WriteProvider)(nil)
	_ providers.SnapshotIDIssuer     = (*WriteProvider)(nil)
	_ providers.StoredObjectDigester = (*WriteProvider)(nil)
	_ providers.SessionWindow        = (*WriteProvider)(nil)
	_ providers.JournalIdentity      = (*WriteProvider)(nil)
	_ providers.JournalScoper        = (*WriteProvider)(nil)
	_ providers.WriterFence          = (*WriteProvider)(nil)
	_ providers.UploadPlanner        = (*WriteProvider)(nil)
	_ providers.DownloadPlanner      = (*WriteProvider)(nil)
)

// NewWriteProvider builds a write provider for a validated write-scope
// descriptor (from ParsePayload). ctx bounds every operation; Close releases
// the background renewer.
func NewWriteProvider(ctx context.Context, d *Descriptor, creds Credentials, opts Options) (*WriteProvider, error) {
	ctl, err := newSessionControl(ctx, d, CommandClassWrite, creds, opts)
	if err != nil {
		return nil, err
	}
	p := &WriteProvider{
		sessionControl: ctl,
		storage:        storageClient(opts.StorageClient),
		identity:       "s3-session",
		singlePutMax:   defaultSinglePutMax,
		partSize:       ctl.desc.PartSizeBytes,
		minPartSize:    minPartSizeBytes,
		partLimit:      maxMultipartParts,
		snapshotID:     ctl.desc.SnapshotID,
	}
	p.configID = strings.TrimSpace(opts.IdentityHint)
	switch {
	case ctl.desc.StorageIdentity != "":
		// The control plane names the destination exactly as the
		// credential-based S3 provider would, so checkpoints and dedupe
		// bases from earlier unbrokered runs to it still match.
		p.identity = ctl.desc.StorageIdentity
	case strings.TrimSpace(opts.IdentityHint) != "":
		p.identity += "|" + strings.TrimSpace(opts.IdentityHint)
	}
	p.idleTimeout = opts.StorageIdleTimeout
	if p.idleTimeout <= 0 {
		p.idleTimeout = defaultStorageIdleTimeout
	}
	return p, nil
}

// Close stops the background renewer and cancels in-flight operations.
func (p *WriteProvider) Close() { p.close() }

// BackupIdentity implements providers.JournalIdentity: the destination
// identity the control plane delivered (the string the S3 provider reports
// for the same destination), or — from a control plane that sends none — the
// session kind plus the caller's hint (the backup configuration).
func (p *WriteProvider) BackupIdentity() string { return p.identity }

// JournalScope implements providers.JournalScoper: the backup configuration,
// so two configurations writing to one destination keep separate checkpoint
// journals.
func (p *WriteProvider) JournalScope() string {
	if p.configID == "" {
		return ""
	}
	return "config=" + p.configID
}

// SnapshotID is the snapshot id this writer currently owns.
func (p *WriteProvider) SnapshotID() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.snapshotID
}

// SetServerSideEncryption records the encryption every PUT must carry; a
// resolved PUT whose signed headers do not name it is refused before any
// byte is sent.
func (p *WriteProvider) SetServerSideEncryption(algorithm, kmsKeyID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sseAlgorithm = algorithm
	p.sseKMSKeyID = kmsKeyID
}

// --- control-plane calls ---

// controlError is a refusal the control plane answered with a code.
type controlError struct {
	op     string
	status int
	code   string
}

func (e *controlError) Error() string {
	if e.code == "" {
		return fmt.Sprintf("storage session: %s refused with status %d", e.op, e.status)
	}
	return fmt.Sprintf("storage session: %s refused with status %d (%s)", e.op, e.status, e.code)
}

func isControlError(err error, status int, code string) bool {
	var ce *controlError
	return errors.As(err, &ce) && ce.status == status && (code == "" || ce.code == code)
}

func errorCode(resp *http.Response) string {
	var wire struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&wire)
	code := wire.Code
	if code == "" {
		code = wire.Error
	}
	if len(code) > 64 {
		code = code[:64]
	}
	return code
}

// call performs one write-session control call and decodes a 200 answer into
// out (nil = ignore the body). Rate limiting and transient failures back
// off within bounds; "previous_writer_active" is waited out for at most
// previousWriterMaxWait; a rejected or ended session ends the provider.
func (p *WriteProvider) call(ctx context.Context, op string, body any, out any) error {
	return p.callWithHeader(ctx, op, body, out, nil)
}

// exhaustedControlRetries means that no definitive answer arrived. A
// multipart completion may have committed before the last retry.
type exhaustedControlRetries struct{ error }

func (e *exhaustedControlRetries) Unwrap() error { return e.error }

// SetWriterWaitProgress registers a callback for the start of a wait and
// each reminder. An empty message clears the status when the wait ends.
// Like the provider, the callback must support concurrent calls.
func (p *WriteProvider) SetWriterWaitProgress(fn func(string)) {
	if fn == nil {
		p.SetWriterWaitDeadline(nil)
		return
	}
	p.SetWriterWaitDeadline(func(until time.Time) {
		if until.IsZero() {
			fn("")
		} else {
			fn(writerWaitMessage)
		}
	})
}

// SetWriterWaitDeadline reports the retry limit. Access can arrive earlier.
// A zero deadline clears the wait.
func (p *WriteProvider) SetWriterWaitDeadline(fn func(time.Time)) {
	p.mu.Lock()
	p.writerWaitProgress = fn
	p.mu.Unlock()
}

type writerWait struct {
	until    time.Time
	progress func(time.Time)
}

const writerWaitMessage = "waiting for the previous backup run's session to end"

func (w *writerWait) report() {
	slog.Info(writerWaitMessage+". Breeze will retry automatically.", "until", w.until)
	if w.progress != nil {
		w.progress(w.until)
	}
}

// Reminders observe the wait without changing its context or retry schedule.
func (w *writerWait) reminders() func() {
	w.report()
	done, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		timer := time.NewTimer(time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-done:
				return
			case <-timer.C:
				w.report()
				timer.Reset(time.Minute)
			}
		}
	}()
	return func() { close(done); <-stopped }
}

// callWithHeader is call that also returns the 200 answer's headers in hdr.
func (p *WriteProvider) callWithHeader(ctx context.Context, op string, body any, out any, hdr *http.Header) (errResult error) {
	if err := p.ensureLease(ctx); err != nil {
		return err
	}
	delay := retryInitialDelay
	var rateWaited, writerWaited, headBackoff time.Duration
	var writer writerWait
	transient := 0
	throttled := 0
	for {
		if err := p.sessionLost(); err != nil {
			return err
		}
		if err := p.checkDeadline(); err != nil {
			return err
		}
		resp, err := p.controlRequest(ctx, op, body)
		if seedLimit(err) {
			return err
		}
		var wait time.Duration
		if err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return fmt.Errorf("storage session: %s cancelled: %w", op, ctxErr)
			}
			transient++
			if transient >= transientMaxAttempts {
				return &exhaustedControlRetries{p.lostIfExpired(fmt.Errorf("storage session: %s failed after %d attempts: %w", op, transient, err))}
			}
			wait = delay
		} else {
			status := resp.StatusCode
			switch {
			case status == http.StatusOK:
				if hdr != nil {
					*hdr = resp.Header.Clone()
				}
				var decodeErr error
				if out != nil {
					decodeErr = json.NewDecoder(io.LimitReader(resp.Body, maxControlResponseBytes)).Decode(out)
				}
				drain(resp)
				if decodeErr != nil {
					return sessionErr("invalid %s answer: %v", op, decodeErr)
				}
				return nil
			case status == http.StatusTooManyRequests:
				retryAfter := httputil.ParseRetryAfter(resp.Header, time.Now())
				drain(resp)
				if rateWaited >= rateLimitMaxTotalWait {
					return sessionErr("%s still rate limited after %s", op, rateWaited.Round(time.Second))
				}
				var throttleErr error
				if precise := headRetryAfter(resp.Header); op == "objects:head" && (precise > 0 || retryAfter > 0) {
					if precise > 0 {
						retryAfter = precise
					}
					// Honor the first delay, then grow even if the broker repeats it.
					wait, throttleErr = p.chargeThrottle(max(retryAfter, headBackoff))
					headBackoff = min(wait, throttleMaxBackoff/2) * 2
				} else {
					wait, throttleErr = p.throttleWait(retryAfter, throttled)
				}
				if throttleErr != nil {
					return throttleErr
				}
				throttled++
				rateWaited += wait
				if op == "objects:resolve" {
					p.readsRefused(wait)
				}
			case status == http.StatusConflict:
				retryAfter := httputil.ParseRetryAfter(resp.Header, time.Now())
				code := errorCode(resp)
				drain(resp)
				if code != "previous_writer_active" {
					return &controlError{op: op, status: status, code: code}
				}
				if noWriterWait(ctx) {
					return fmt.Errorf("%w (%s)", providers.ErrPreviousWriterActive, op)
				}
				wait = retryAfter
				if wait <= 0 {
					wait = previousWriterDefaultWait
				}
				if writerWaited+wait > previousWriterMaxWait {
					return fmt.Errorf("%w (%s: waited %s)", providers.ErrPreviousWriterActive, op, writerWaited.Round(time.Second))
				}
				if writer.until.IsZero() {
					now := time.Now()
					writer.until = now.Add(min(previousWriterMaxWait, p.TimeUntilDeadline()))
					if end, ok := ctx.Deadline(); ok && end.Before(writer.until) {
						writer.until = end
					}
					p.mu.Lock()
					writer.progress = p.writerWaitProgress
					p.mu.Unlock()
					stopReminders := writer.reminders()
					defer func() {
						stopReminders()
						if errResult == nil {
							slog.Info("Backup session access granted. Breeze will continue the backup.")
						}
						if writer.progress != nil {
							writer.progress(time.Time{})
						}
					}()
				}
				writerWaited += wait
			case op == "objects:head" && status == http.StatusBadGateway:
				// HEAD is charged even when storage fails. Let headBatch bound the retry.
				drain(resp)
				return &controlError{op: op, status: status}
			case isRetryableStatus(status):
				drain(resp)
				transient++
				if transient >= transientMaxAttempts {
					return &exhaustedControlRetries{p.lostIfExpired(sessionErr("%s failed with status %d after %d attempts", op, status, transient))}
				}
				wait = httputil.ParseRetryAfter(resp.Header, time.Now())
				if wait <= 0 {
					wait = delay
				}
			case status == http.StatusUnauthorized, status == http.StatusNotFound, status == http.StatusGone:
				drain(resp)
				return p.markLost(fmt.Errorf("%s rejected with status %d", op, status))
			case status >= 300 && status < 400:
				drain(resp)
				return p.markLost(fmt.Errorf("control plane answered %s with a redirect (status %d); redirects are not followed", op, status))
			default:
				code := errorCode(resp)
				drain(resp)
				return &controlError{op: op, status: status, code: code}
			}
		}
		if sleepErr := retrySleep(ctx, wait); sleepErr != nil {
			return fmt.Errorf("storage session: %s cancelled during backoff: %w", op, sleepErr)
		}
		delay *= 2
		if delay > retryMaxDelay {
			delay = retryMaxDelay
		}
	}
}

// noWriterWaitKey marks a context whose calls answer
// providers.ErrPreviousWriterActive at once instead of waiting (uploads: the
// caller waits outside the file's own deadline, via AwaitWriteAccess).
type noWriterWaitKey struct{}

func withoutWriterWait(ctx context.Context) context.Context {
	return context.WithValue(ctx, noWriterWaitKey{}, true)
}

func noWriterWait(ctx context.Context) bool {
	v, _ := ctx.Value(noWriterWaitKey{}).(bool)
	return v
}

// AwaitWriteAccess implements providers.WriterFence: it asks for an upload
// URL for this snapshot's upload lease (never used), which the control plane
// grants only once no earlier writer of the snapshot can still write it —
// waiting within previousWriterMaxWait. A read-only session has nothing to
// wait for.
func (p *WriteProvider) AwaitWriteAccess(ctx context.Context) error {
	p.mu.Lock()
	readOnly := p.readOnly
	id := p.snapshotID
	p.mu.Unlock()
	if readOnly {
		return nil
	}
	ctx, stop := p.merge(ctx)
	defer stop()
	var zero int64
	_, err := p.resolveOne(ctx, writeRequest{Method: http.MethodPut, Key: "snapshots/" + id + "/upload.lease", Size: &zero})
	return err
}

// --- keys ---

func (p *WriteProvider) ownsKey(key string) bool {
	parsed, ok := bmr.ParseObjectKey(key)
	return ok && parsed.SnapshotID == p.SnapshotID()
}

func (p *WriteProvider) checkWritable(key string) error {
	if !p.ownsKey(key) {
		return sessionErr("object %q is outside the snapshot this session writes", key)
	}
	p.mu.Lock()
	readOnly := p.readOnly
	p.mu.Unlock()
	if readOnly {
		return sessionErr("the snapshot this session resumed is already published; it cannot be changed")
	}
	return nil
}

func (p *WriteProvider) markWrote() {
	p.mu.Lock()
	p.wrote = true
	p.mu.Unlock()
}

// --- resume ---

// ResumeSnapshot asks the control plane to let this session continue
// journalID instead of the id it was issued. Allowed once, before any
// upload. See providers.SnapshotIDIssuer.
func (p *WriteProvider) ResumeSnapshot(ctx context.Context, journalID string) (providers.ResumeMode, error) {
	if !validSnapshotID(journalID) {
		return 0, fmt.Errorf("%w: journaled snapshot id is malformed", providers.ErrSnapshotNotResumable)
	}
	p.mu.Lock()
	if journalID == p.snapshotID {
		readOnly := p.readOnly
		p.mu.Unlock()
		if readOnly {
			return providers.ResumeReadOnlyCompletion, nil
		}
		return providers.ResumeWrite, nil
	}
	if p.resumeCalled || p.wrote {
		p.mu.Unlock()
		return 0, fmt.Errorf("%w: a resume must come before any upload and happens at most once", providers.ErrSnapshotNotResumable)
	}
	p.resumeCalled = true
	p.mu.Unlock()

	ctx, stop := p.merge(ctx)
	defer stop()
	var out struct {
		SnapshotID string `json:"snapshotId"`
		Mode       string `json:"mode"`
		Takeover   bool   `json:"takeover"`
	}
	err := p.call(ctx, "snapshot:resume", map[string]any{"snapshotId": journalID}, &out)
	switch {
	case err == nil:
	case isControlError(err, http.StatusConflict, "not_resumable"), isControlError(err, http.StatusBadRequest, ""):
		return 0, fmt.Errorf("%w: %v", providers.ErrSnapshotNotResumable, err)
	default:
		return 0, err
	}
	if out.SnapshotID != journalID {
		return 0, sessionErr("resume answered snapshot %q, asked for %q", out.SnapshotID, journalID)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch out.Mode {
	case "write":
		p.snapshotID = journalID
		if out.Takeover {
			return providers.ResumeTakeover, nil
		}
		return providers.ResumeWrite, nil
	case "read_only_completion":
		p.snapshotID = journalID
		p.readOnly = true
		return providers.ResumeReadOnlyCompletion, nil
	default:
		return 0, sessionErr("resume answered unknown mode %q", out.Mode)
	}
}

// --- resolve ---

type writeRequest struct {
	SHA256     string `json:"sha256,omitempty"`
	MD5        string `json:"md5,omitempty"`
	Method     string `json:"method"`
	Key        string `json:"key"`
	Size       *int64 `json:"size,omitempty"`
	UploadID   string `json:"uploadId,omitempty"`
	PartNumber int    `json:"partNumber,omitempty"`
}

type resolvedWrite struct {
	url       *url.URL
	headers   http.Header
	expiresAt time.Time
}

// resolveOne exchanges one write request for a presigned URL, taking it
// from the batch cache when an earlier batch already resolved it (see
// resolveWithLookahead).
func (p *WriteProvider) resolveOne(ctx context.Context, req writeRequest) (*resolvedWrite, error) {
	return p.resolveWithLookahead(ctx, req, nil)
}

func (p *WriteProvider) checkEncryption(h http.Header) error {
	p.mu.Lock()
	alg, kms := p.sseAlgorithm, p.sseKMSKeyID
	p.mu.Unlock()
	if alg == "" {
		return nil
	}
	if got := h.Get("X-Amz-Server-Side-Encryption"); got != alg {
		return sessionErr("the upload URL does not carry the planned server-side encryption (%s)", alg)
	}
	if alg == "aws:kms" && kms != "" && h.Get("X-Amz-Server-Side-Encryption-Aws-Kms-Key-Id") != kms {
		return sessionErr("the upload URL names a different server-side encryption key")
	}
	return nil
}

// localURLExpiry is when an issued URL expires on THIS device's clock, so a
// device clock that is off the control plane's neither cancels every attempt
// nor lets one run long past its URL: received plus the URL's remaining
// lifetime (expiresIn, whole seconds) when the control plane states it;
// otherwise the stated expiry moved by the clock difference the answer's
// Date header shows; otherwise the stated expiry as is. Never later than
// maxURLLifetime after receipt.
func localURLExpiry(received time.Time, expiresIn *int64, dateHeader string, expiresAt time.Time) time.Time {
	local := expiresAt
	switch {
	case expiresIn != nil && *expiresIn >= 0:
		local = received.Add(time.Duration(*expiresIn) * time.Second)
	case dateHeader != "":
		if serverNow, err := http.ParseTime(dateHeader); err == nil {
			local = expiresAt.Add(received.Sub(serverNow))
		}
	}
	if limit := received.Add(maxURLLifetime); local.After(limit) {
		local = limit
	}
	return local
}

// --- storage requests ---

// hashingReader hashes and counts every byte read through it and reports
// progress; it is the only reader of an upload body.
type hashingReader struct {
	r      io.Reader
	h      hash.Hash
	n      int64
	onRead func(n int64)
	also   hash.Hash // a second digest of the same bytes, or nil
}

func (r *hashingReader) Read(b []byte) (int, error) {
	n, err := r.r.Read(b)
	if n > 0 {
		_, _ = r.h.Write(b[:n])
		if r.also != nil {
			_, _ = r.also.Write(b[:n])
		}
		r.n += int64(n)
		if r.onRead != nil {
			r.onRead(r.n)
		}
	}
	return n, err
}

func (r *hashingReader) digest() providers.UploadDigest {
	return providers.UploadDigest{SHA256: hex.EncodeToString(r.h.Sum(nil)), Size: r.n}
}

// idleContext returns a context cancelled with errStorageStalled when touch
// is not called for p.idleTimeout and, when urlExpiresAt is set, with
// errURLExpired once urlExpiresAt plus urlTransferGrace has passed; and a
// mapper turning those cancellations into a storageStallError or a
// urlExpiredError.
func (p *WriteProvider) idleContext(parent context.Context, urlExpiresAt time.Time) (context.Context, func(), func(error) error, func()) {
	ctx, cancel := context.WithCancelCause(parent)
	// The idle watchdog goes through the same seam as the read path's
	// (idleAfterFunc, #7380/#8500); the URL-expiry timer below stays on real
	// time.
	timer := idleAfterFunc(p.idleTimeout, func() { cancel(errStorageStalled) })
	touch := func() { timer.Reset(p.idleTimeout) }
	var expiry *time.Timer
	if !urlExpiresAt.IsZero() {
		expiry = time.AfterFunc(time.Until(urlExpiresAt.Add(urlTransferGrace)), func() { cancel(errURLExpired) })
	}
	mapErr := func(err error) error {
		if err == nil || parent.Err() != nil {
			return err
		}
		switch cause := context.Cause(ctx); {
		case errors.Is(cause, errStorageStalled):
			return &storageStallError{idle: p.idleTimeout}
		case errors.Is(cause, errURLExpired):
			return &urlExpiredError{}
		}
		return err
	}
	return ctx, touch, mapErr, func() {
		timer.Stop()
		if expiry != nil {
			expiry.Stop()
		}
		cancel(nil)
	}
}

type putActivityKey struct{}

// WithPutActivity reports the start and end of each storage PUT to the
// backup forecast. Concurrent uploads can call observe concurrently.
func (p *WriteProvider) WithPutActivity(ctx context.Context, observe func(bool)) context.Context {
	return context.WithValue(ctx, putActivityKey{}, observe)
}

// sendPut PUTs size bytes from body to a resolved URL with exactly its signed
// headers plus Content-Length — never a credential — and follows no
// redirect. It returns the response's ETag.
func (p *WriteProvider) sendPut(ctx context.Context, obj *resolvedWrite, key string, body io.Reader, size int64, touch func()) (string, error) {
	if err := p.refusals.err(); err != nil {
		return "", err
	}
	var reqBody io.Reader = http.NoBody
	if size > 0 {
		reqBody = &progressReader{r: body, onRead: touch}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, obj.url.String(), reqBody)
	if err != nil {
		return "", fmt.Errorf("storage session: build storage request: %w", err)
	}
	req.ContentLength = size
	for name, values := range obj.headers {
		for _, v := range values {
			req.Header.Add(name, v)
		}
	}
	if observe, _ := ctx.Value(putActivityKey{}).(func(bool)); observe != nil {
		observe(true)
		defer observe(false)
	}
	resp, err := p.storage.Do(req)
	if err != nil {
		return "", newStorageTransportError("upload", err)
	}
	touch()
	defer drain(resp)
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		p.refusals.succeeded()
		return resp.Header.Get("ETag"), nil
	case isRedirect(resp.StatusCode):
		return "", sessionErr("storage answered an upload with a redirect (status %d); redirects are not followed", resp.StatusCode)
	default:
		return "", p.refusals.refused(key, true, newStorageStatusError(resp))
	}
}

// retryState bounds the retries of one object operation.
type retryState struct {
	attempts, reResolves, stalls, expiries int
	delay                                  time.Duration
}

// next decides whether err is worth another attempt, sleeping as needed.
func (s *retryState) next(ctx context.Context, err error) (bool, error) {
	if s.delay == 0 {
		s.delay = retryInitialDelay
	}
	var statusErr *storageStatusError
	var transportErr *storageTransportError
	var stallErr *storageStallError
	var expiredErr *urlExpiredError
	var wait time.Duration
	switch {
	case errors.As(err, &expiredErr):
		if s.expiries >= maxExpiryRetries {
			return false, err
		}
		s.expiries++
		return true, nil
	case errors.As(err, &stallErr):
		if s.stalls >= maxStallRetries {
			return false, err
		}
		s.stalls++
		return true, nil
	case errors.As(err, &statusErr) && statusErr.status == http.StatusForbidden:
		if s.reResolves >= maxReResolves {
			return false, err
		}
		s.reResolves++
		return true, nil
	case errors.As(err, &statusErr) && isRetryableStatus(statusErr.status):
		wait = statusErr.retryAfter
	case errors.As(err, &transportErr):
		if ctx.Err() != nil {
			return false, fmt.Errorf("storage session: transfer cancelled: %w (%w)", ctx.Err(), err)
		}
	default:
		return false, err
	}
	s.attempts++
	if s.attempts >= transientMaxAttempts {
		return false, err
	}
	if wait <= 0 {
		wait = s.delay
	}
	if sleepErr := retrySleep(ctx, wait); sleepErr != nil {
		return false, fmt.Errorf("storage session: transfer cancelled: %w", sleepErr)
	}
	s.delay *= 2
	if s.delay > retryMaxDelay {
		s.delay = retryMaxDelay
	}
	return true, nil
}

// --- uploads ---

// Upload implements providers.BackupProvider.
func (p *WriteProvider) Upload(localPath, remotePath string) error {
	_, err := p.UploadWithDigest(p.base, localPath, remotePath)
	return err
}

// UploadContext uploads localPath to remotePath.
func (p *WriteProvider) UploadContext(ctx context.Context, localPath, remotePath string) error {
	_, err := p.UploadWithDigest(ctx, localPath, remotePath)
	return err
}

// UploadWithDigest implements providers.DigestUploader: the digest is of the
// bytes read once from localPath and sent, which is what the stored object
// holds. It never answers providers.ErrDigestUnavailable.
func (p *WriteProvider) UploadWithDigest(ctx context.Context, localPath, remotePath string) (providers.UploadDigest, error) {
	if err := p.checkWritable(remotePath); err != nil {
		return providers.UploadDigest{}, err
	}
	if strings.TrimSpace(localPath) == "" {
		return providers.UploadDigest{}, sessionErr("local source path is required")
	}
	if err := p.refusals.err(); err != nil {
		// Not even a resolve: the destination already refused this run.
		return providers.UploadDigest{}, err
	}
	ctx, stop := p.merge(ctx)
	defer stop()
	ctx = withoutWriterWait(ctx)
	p.mu.Lock()
	single, multi := p.singleTier, p.multipartTier
	head, found := p.recovery[remotePath]
	delete(p.recovery, remotePath)
	if idx, planned := p.batch.uploadIdx[remotePath]; found && planned {
		// This worker now owns the source, including any necessary PUT.
		p.batch.uploads[idx].LocalPath = ""
	}
	p.mu.Unlock()
	info, err := literalpath.Stat(localPath)
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to open source file: %w", err)
	}
	// Proof changes the signing of each kind, never the upload threshold.
	if info.Size() > p.singlePutMax {
		return p.multipartUpload(ctx, localPath, remotePath, 0, multi != "")
	}
	seedReadBackFailed := false
	if found && info.Size() == head.size {
		d, match, err := p.recoverUpload(ctx, localPath, remotePath, single, head)
		if err != nil {
			return providers.UploadDigest{}, err
		}
		if match {
			method := "SHA-256 read-back"
			if head.usable(single) {
				method = proofMethod(single)
			}
			reportRecovery(ctx, method)
			return d, nil
		}
		// An inconclusive seed HEAD already went through the full read-back
		// retry policy. Keep the conditional PUT and any fresh positive HEAD,
		// but do not repeat that read if the conflict is still inconclusive.
		seedReadBackFailed = single != "" && !head.usable(single)
	}
	return p.putUpload(ctx, localPath, remotePath, single, multi != "", seedReadBackFailed)
}

func (p *WriteProvider) putUpload(ctx context.Context, localPath, key, tier string, multipartProved, seedReadBackFailed bool) (providers.UploadDigest, error) {
	var retry retryState
	existingChecked := false
	for {
		d, err := p.putAttempt(ctx, localPath, key, tier, multipartProved)
		if err == nil {
			return d, nil
		}
		var statusErr *storageStatusError
		readBack := errors.Is(err, errNeedsReadBack)
		if readBack || errors.As(err, &statusErr) && statusErr.status == http.StatusPreconditionFailed {
			// A create-only PUT found the key taken. Under this session's
			// own unpublished snapshot that is an earlier attempt's object:
			// keep it when it already holds these bytes, otherwise remove it
			// and upload again (once).
			if existingChecked {
				return providers.UploadDigest{}, sessionErr("object %s already exists", key)
			}
			existingChecked = true
			// A bound PUT already checked the key by HEAD inside putAttempt.
			if tier == "" || (readBack && !seedReadBackFailed) {
				stored, same, checkErr := p.existingMatchesSource(ctx, localPath, key, readBack)
				if checkErr != nil {
					return providers.UploadDigest{}, checkErr
				}
				if same {
					reportRecovery(ctx, "SHA-256 read-back")
					return stored, nil
				}
			}
			if delErr := p.deleteContext(ctx, key); delErr != nil {
				return providers.UploadDigest{}, fmt.Errorf("storage session: replace earlier object %s: %w", key, delErr)
			}
			continue
		}
		var expiredErr *urlExpiredError
		if errors.As(err, &expiredErr) {
			// The link cannot carry the whole object within a URL's life:
			// send it in parts small enough to finish in time instead.
			if info, statErr := literalpath.Stat(localPath); statErr == nil && info.Size() > p.minPartSize {
				return p.multipartUpload(ctx, localPath, key, max(p.minPartSize, info.Size()/4), multipartProved)
			}
		}
		again, finalErr := retry.next(ctx, err)
		if !again {
			return providers.UploadDigest{}, finalErr
		}
	}
}

// putAttempt resolves a PUT URL for the file's current size and sends
// exactly that many bytes, hashing them as they are read.
func (p *WriteProvider) putAttempt(ctx context.Context, localPath, key, tier string, multipartProved bool) (providers.UploadDigest, error) {
	file, err := literalpath.Open(localPath)
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to open source file: %w", err)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to stat source file: %w", err)
	}
	size := info.Size()
	if (tier != "" || multipartProved) && size > p.singlePutMax {
		// The source grew after the initial stat.
		return p.uploadParts(ctx, file, key, size, 0, partSigning{bound: multipartProved})
	}
	if tier != "" {
		return p.boundPut(ctx, file, key, size, tier, false)
	}
	obj, err := p.resolveOne(ctx, writeRequest{Method: http.MethodPut, Key: key, Size: &size})
	if err != nil {
		return providers.UploadDigest{}, err
	}
	if err := p.checkEncryption(obj.headers); err != nil {
		return providers.UploadDigest{}, err
	}
	progress := providers.UploadProgressFunc(ctx)
	body := &hashingReader{r: io.LimitReader(file, size), h: sha256.New(), onRead: progress}
	proof := p.beginETagProof(ctx, body)
	attemptCtx, touch, mapErr, done := p.idleContext(ctx, obj.expiresAt)
	defer done()
	started := time.Now()
	etag, err := p.sendPut(attemptCtx, obj, key, body, size, touch)
	if err != nil {
		return providers.UploadDigest{}, mapErr(err)
	}
	p.recordThroughput(size, time.Since(started))
	if body.n != size {
		return providers.UploadDigest{}, sessionErr("source file %s changed size while it was uploaded", filepath.Base(localPath))
	}
	p.finishETagProof(ctx, key, size, proof, etag)
	return body.digest(), nil
}

// existingMatchesSource compares the stored object with the source file as
// it is now. When they are the same bytes the stored object's digest is
// returned with true.
func (p *WriteProvider) existingMatchesSource(ctx context.Context, localPath, key string, replaceUnreadable bool) (providers.UploadDigest, bool, error) {
	stored, err := p.StoredObjectDigest(ctx, key)
	if err != nil {
		// Only a seed taking over an unreadable object can fall back to
		// replacement. Preserve cancellation, session limits and source errors.
		if replaceUnreadable && canReplaceUnreadable(ctx, err) {
			return providers.UploadDigest{}, false, nil
		}
		if errors.Is(err, providers.ErrObjectNotFound) {
			return providers.UploadDigest{}, false, nil
		}
		return providers.UploadDigest{}, false, err
	}
	local, err := fileDigest(ctx, localPath)
	if err != nil {
		return providers.UploadDigest{}, false, err
	}
	return stored, local == stored, nil
}

func fileDigest(ctx context.Context, localPath string) (providers.UploadDigest, error) {
	f, err := literalpath.Open(localPath)
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to open source file: %w", err)
	}
	defer func() { _ = f.Close() }()
	r := &hashingReader{r: &ctxReader{ctx: ctx, r: f}, h: sha256.New()}
	if _, err := io.Copy(io.Discard, r); err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to read source file: %w", err)
	}
	return r.digest(), nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c *ctxReader) Read(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(b)
}

// multipartPlan returns the initial part size for a size-byte object: want
// (0 = the session's part size), raised so the object fits the part limit.
func (p *WriteProvider) multipartPlan(size, want int64) (int64, error) {
	partSize := p.partSize
	if want > 0 {
		partSize = want
	}
	if need := minPartFor(size, p.partLimit); partSize < need {
		partSize = need
	}
	if partSize > maxPartSizeBytes {
		return 0, sessionErr("object of %d bytes is too large for a multipart upload", size)
	}
	return partSize, nil
}

// minPartFor is the smallest part size that sends remaining bytes in at most
// parts parts.
func minPartFor(remaining int64, parts int) int64 {
	if parts < 1 {
		return remaining
	}
	return (remaining + int64(parts) - 1) / int64(parts)
}

type completedPart struct {
	SHA256     string `json:"sha256,omitempty"`
	PartNumber int    `json:"partNumber"`
	ETag       string `json:"etag"`
}

// appliedEncryption is what multipart:create reports about the new upload's
// server-side encryption: the algorithm (and KMS key) storage confirmed, and
// whether that matches what the control plane requested. The answer is null
// when nothing was requested and storage confirmed nothing.
type appliedEncryption struct {
	Algorithm *string `json:"algorithm"`
	KMSKeyID  string  `json:"kmsKeyId"`
	Matches   bool    `json:"matches"`
}

// checkAppliedEncryption decides whether parts may be sent to a new
// multipart upload. With encryption planned, the answer must confirm the
// planned algorithm and match the request (the control plane compares the KMS
// key, which storage reports by its full name). With none planned, a null
// answer or a matching one is accepted. An absent answer (an older control
// plane) counts as null.
func (p *WriteProvider) checkAppliedEncryption(applied *appliedEncryption) error {
	p.mu.Lock()
	alg := p.sseAlgorithm
	p.mu.Unlock()
	if alg != "" {
		if applied == nil || !applied.Matches || applied.Algorithm == nil || *applied.Algorithm != alg {
			return sessionErr("the multipart upload was not created with the planned server-side encryption (%s)", alg)
		}
		return nil
	}
	if applied != nil && !applied.Matches {
		return sessionErr("the multipart upload's server-side encryption does not match what was requested")
	}
	return nil
}

// multipartUpload streams the file to a multipart upload, one part at a
// time, straight from the file (nothing is buffered). The digest is of the
// bytes sent, in order: every part attempt restarts the running SHA-256 from
// its state before that part, so a retried part — which re-reads the file —
// contributes exactly the bytes its successful attempt sent. A part that
// outlasts its URL is sent again as a smaller part. The control plane
// creates and completes the upload; any failure aborts it (best effort — the
// control plane's cleanup makes the abort durable). initialPart (0 = the
// session's part size) sets the first part size.
//
// Size limit: every part must finish within its URL's lifetime (at most
// maxURLLifetime, plus urlTransferGrace) and an upload has at most
// maxMultipartParts parts, so the largest object a link can carry is about
// maxMultipartParts × (the bytes it moves in ~5.5 minutes) — for example
// about 3.3 TB at 1 MB/s. A larger object fails with an error naming this
// limit once its parts cannot shrink any further.
func (p *WriteProvider) multipartUpload(ctx context.Context, localPath, key string, initialPart int64, bound bool) (providers.UploadDigest, error) {
	file, err := literalpath.Open(localPath)
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to open source file: %w", err)
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("failed to stat source file: %w", err)
	}
	size := info.Size()
	return p.uploadParts(ctx, file, key, size, initialPart, partSigning{bound: bound})
}

type partSigning struct {
	bound bool
	probe bool
	wrong bool // negative probe only
}

func (p *WriteProvider) uploadParts(ctx context.Context, file io.ReaderAt, key string, size, initialPart int64, signing partSigning) (providers.UploadDigest, error) {
	partSize, err := p.multipartPlan(size, initialPart)
	if err != nil {
		return providers.UploadDigest{}, err
	}

	p.markWrote()
	var created struct {
		UploadID          string             `json:"uploadId"`
		AppliedEncryption *appliedEncryption `json:"appliedEncryption"`
	}
	create := map[string]any{"key": key}
	if signing.bound {
		create["checksumAlgorithm"] = "SHA256"
	}
	if err := p.call(ctx, "multipart:create", create, &created); err != nil {
		return providers.UploadDigest{}, err
	}
	if created.UploadID == "" || len(created.UploadID) > 1024 {
		return providers.UploadDigest{}, sessionErr("multipart:create returned no usable upload id")
	}
	uploadID := created.UploadID
	abort := func() {
		abortCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), providers.SeedAbortTimeout(ctx, abortTimeout))
		defer cancel()
		if err := p.call(abortCtx, "multipart:abort", map[string]any{"key": key, "uploadId": uploadID}, nil); err != nil {
			slog.Warn("storage session: multipart abort failed; the control plane cleans it up", "error", err.Error())
		}
	}
	if err := p.checkAppliedEncryption(created.AppliedEncryption); err != nil {
		abort()
		return providers.UploadDigest{}, err
	}

	h := sha256.New()
	progress := providers.UploadProgressFunc(ctx)
	var sent int64
	var parts []completedPart
	for number := 1; sent < size || (signing.bound && number == 1); number++ {
		if number > p.partLimit {
			abort()
			return providers.UploadDigest{}, sessionErr("object %s needs more than %d parts", key, p.partLimit)
		}
		part := completedPart{PartNumber: number}
		etag, n, err := p.streamPart(ctx, file, key, uploadID, &part, sent, size, partSize, h, progress, signing)
		if err != nil {
			abort()
			if ctx.Err() != nil {
				return providers.UploadDigest{}, fmt.Errorf("storage session: upload cancelled: %w", ctx.Err())
			}
			return providers.UploadDigest{}, err
		}
		if n < partSize {
			partSize = n // a part that had to shrink keeps later parts small too
		}
		sent += n
		part.ETag = etag
		parts = append(parts, part)
	}
	digest := providers.UploadDigest{SHA256: hex.EncodeToString(h.Sum(nil)), Size: sent}

	if signing.wrong {
		// The store accepted a deliberately corrupt part. Never publish it.
		abort()
		return digest, nil
	}
	composite := ""
	if signing.bound {
		h := sha256.New()
		for _, part := range parts {
			raw, _ := base64.StdEncoding.DecodeString(part.SHA256)
			h.Write(raw)
		}
		composite = base64.StdEncoding.EncodeToString(h.Sum(nil)) + "-" + strconv.Itoa(len(parts))
	}
	if err := p.completeMultipart(ctx, key, uploadID, parts, digest, composite); err != nil {
		abort()
		if errors.Is(err, errReusedMultipart) {
			// Read-back proved the bytes, not this upload's composite checksum.
			reportRecovery(ctx, "SHA-256 read-back")
			return digest, nil
		}
		return providers.UploadDigest{}, err
	}
	return digest, nil
}

// streamPart sends part number, starting at offset, of at most partSize
// bytes, retrying within bounds; a part that outlasts its URL is retried
// smaller (never below minPartSize, nor below what keeps the rest within the
// part limit). h is advanced by exactly the bytes of the successful attempt.
// It returns the part's ETag and length.
func (p *WriteProvider) streamPart(ctx context.Context, file io.ReaderAt, key, uploadID string, part *completedPart, offset, size, partSize int64, h hash.Hash, progress func(int64), signing partSigning) (string, int64, error) {
	number := part.PartNumber
	marshaler, ok := h.(encoding.BinaryMarshaler)
	if !ok {
		return "", 0, sessionErr("digest state cannot be saved")
	}
	before, err := marshaler.MarshalBinary()
	if err != nil {
		return "", 0, fmt.Errorf("storage session: save digest state: %w", err)
	}
	remaining := size - offset
	floor := max(minPartFor(remaining, p.partLimit-number+1), min(p.minPartSize, remaining))
	n := min(max(partSize, floor), remaining)
	var retry retryState
	for {
		if err := h.(encoding.BinaryUnmarshaler).UnmarshalBinary(before); err != nil {
			return "", 0, fmt.Errorf("storage session: restore digest state: %w", err)
		}
		etag, err := p.partAttempt(ctx, file, key, uploadID, part, offset, n, h, progress, size, signing.bound, signing.wrong)
		if err == nil {
			return etag, n, nil
		}
		// Probe the store once, just like the single PUT probe. In
		// particular, a 403 is evidence about support, not a stale URL.
		if signing.probe {
			return "", 0, err
		}
		var expiredErr *urlExpiredError
		if errors.As(err, &expiredErr) && n > floor {
			n = max(n/2, floor)
			continue
		}
		again, finalErr := retry.next(ctx, err)
		if !again {
			if errors.As(finalErr, &expiredErr) {
				return "", 0, sessionErr("object of %d bytes is too large to upload over this link: with at most %d parts every part must be at least %d bytes, "+
					"and a part that size does not finish within its upload URL's lifetime (at most %s, plus %s)",
					size, p.partLimit, n, maxURLLifetime, urlTransferGrace)
			}
			return "", 0, finalErr
		}
	}
}

// nextParts plans UploadPart requests for the parts after part number,
// sized as streamPart will size them while no part shrinks (a shrink makes
// the planned sizes stale; their URLs are then resolved again), within the
// batch window.
func (p *WriteProvider) nextParts(key, uploadID string, number int, offset, size, partSize int64) []writeRequest {
	budget := p.windowBytes()
	var out []writeRequest
	var planned int64
	for n := number + 1; offset < size && len(out) < p.desc.MaxBatch-1 && n <= p.partLimit; n++ {
		remaining := size - offset
		floor := max(minPartFor(remaining, p.partLimit-n+1), min(p.minPartSize, remaining))
		part := min(max(partSize, floor), remaining)
		if planned+part > budget {
			break
		}
		planned += part
		out = append(out, writeRequest{Method: "UPLOAD_PART", Key: key, Size: &part, UploadID: uploadID, PartNumber: n})
		offset += part
	}
	return out
}

// partAttempt resolves an UploadPart URL for n bytes at offset and sends
// them from the file, hashing them into h as they are read.
func (p *WriteProvider) partAttempt(ctx context.Context, file io.ReaderAt, key, uploadID string, part *completedPart, offset, n int64, h hash.Hash, progress func(int64), size int64, bound, wrong bool) (string, error) {
	number := part.PartNumber
	req := writeRequest{Method: "UPLOAD_PART", Key: key, Size: &n, UploadID: uploadID, PartNumber: number}
	var obj *resolvedWrite
	var err error
	if bound {
		obj, _, err = p.resolveBound(ctx, &req, file, offset, size, "A", wrong)
		part.SHA256 = req.SHA256
	} else {
		obj, err = p.resolveWithLookahead(ctx, req, p.nextParts(key, uploadID, number, offset+n, size, n))
	}
	if err != nil {
		return "", err
	}
	var onRead func(int64)
	if progress != nil {
		onRead = func(read int64) { progress(offset + read) }
	}
	body := &hashingReader{r: io.NewSectionReader(file, offset, n), h: h, onRead: onRead}
	attemptCtx, touch, mapErr, done := p.idleContext(ctx, obj.expiresAt)
	defer done()
	started := time.Now()
	etag, err := p.sendPut(attemptCtx, obj, key, body, n, touch)
	if err != nil {
		return "", mapErr(err)
	}
	p.recordThroughput(n, time.Since(started))
	if body.n != n {
		return "", sessionErr("source file changed size while it was uploaded")
	}
	if strings.TrimSpace(etag) == "" {
		return "", sessionErr("storage returned no ETag for part %d", number)
	}
	return etag, nil
}

// completeMultipart asks the control plane to complete the upload. A
// create-only completion that finds the key taken keeps an object holding
// exactly these bytes, otherwise removes it and completes again (once). A
// completion the control plane no longer knows may have succeeded on an
// earlier, unanswered attempt: it counts when the stored object holds these
// bytes.
func (p *WriteProvider) completeMultipart(ctx context.Context, key, uploadID string, parts []completedPart, digest providers.UploadDigest, composite string) error {
	body := map[string]any{"key": key, "uploadId": uploadID, "parts": parts}
	replaced := false
	for {
		err := p.call(ctx, "multipart:complete", body, nil)
		if err == nil {
			if composite != "" {
				reportEvidence(ctx, "A", composite)
			}
			return nil
		}
		existing := isControlError(err, http.StatusPreconditionFailed, "")
		var exhausted *exhaustedControlRetries
		ambiguous := composite != "" && errors.As(err, &exhausted)
		if !existing && !ambiguous && !isControlError(err, http.StatusForbidden, "unknown_upload") {
			return err
		}
		readBack := composite == ""
		if !readBack {
			same, headErr := p.matchesDigest(ctx, key, digest.Size, "A", composite, true)
			readBack = errors.Is(headErr, errNeedsReadBack)
			if headErr != nil && !readBack {
				return headErr
			}
			if same {
				reportEvidence(ctx, "A", composite)
				if existing {
					reportRecovery(ctx, "SHA-256 checksum")
				}
				return nil
			}
		}
		if readBack {
			stored, storedErr := p.StoredObjectDigest(ctx, key)
			if storedErr != nil && !errors.Is(storedErr, providers.ErrObjectNotFound) &&
				(!existing || composite == "" || !canReplaceUnreadable(ctx, storedErr)) {
				return storedErr
			}
			if storedErr == nil && stored == digest {
				if existing {
					return errReusedMultipart
				}
				return nil
			}
		}
		if !existing || replaced {
			return err
		}
		replaced = true
		if delErr := p.deleteContext(ctx, key); delErr != nil {
			return fmt.Errorf("storage session: replace earlier object %s: %w", key, delErr)
		}
	}
}

// --- reads ---

// Download implements providers.BackupProvider.
func (p *WriteProvider) Download(remotePath, localPath string) error {
	return p.DownloadContext(p.base, remotePath, localPath)
}

// DownloadContext fetches remotePath (a key under this session's snapshot,
// or the server-selected base manifest) into localPath.
func (p *WriteProvider) DownloadContext(ctx context.Context, remotePath, localPath string) error {
	if remotePath == "" {
		return sessionErr("object key is required")
	}
	if strings.TrimSpace(localPath) == "" {
		return sessionErr("local destination path is required")
	}
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return fmt.Errorf("storage session: create destination directory: %w", err)
	}
	return p.getObject(ctx, remotePath, func(body io.Reader) error {
		file, err := os.Create(localPath)
		if err != nil {
			return fmt.Errorf("storage session: create local destination file: %w", err)
		}
		_, copyErr := io.Copy(providers.DownloadProgressWriter(ctx, file), body)
		closeErr := file.Close()
		if copyErr == nil {
			copyErr = closeErr
		}
		if copyErr != nil {
			_ = os.Remove(localPath)
		}
		return copyErr
	})
}

// StoredObjectDigest implements providers.StoredObjectDigester by reading the
// object back through a GET URL.
func (p *WriteProvider) StoredObjectDigest(ctx context.Context, remotePath string) (providers.UploadDigest, error) {
	var d providers.UploadDigest
	err := p.getObject(ctx, remotePath, func(body io.Reader) error {
		r := &hashingReader{r: body, h: sha256.New()}
		if _, err := io.Copy(io.Discard, r); err != nil {
			return err
		}
		d = r.digest()
		return nil
	})
	return d, err
}

// getObject resolves a GET URL for key and hands the body to sink, retrying
// stalls, refused URLs and transient failures within bounds. Redirects are
// not followed.
func (p *WriteProvider) getObject(ctx context.Context, key string, sink func(io.Reader) error) error {
	ctx, stop := p.merge(ctx)
	defer stop()
	var retry retryState
	for {
		err := p.getAttempt(ctx, key, sink)
		if err == nil {
			return nil
		}
		again, finalErr := retry.next(ctx, err)
		if !again {
			return finalErr
		}
	}
}

func (p *WriteProvider) getAttempt(ctx context.Context, key string, sink func(io.Reader) error) error {
	if err := p.refusals.err(); err != nil {
		return err
	}
	obj, err := p.resolveOne(ctx, writeRequest{Method: http.MethodGet, Key: key})
	if err != nil {
		return err
	}
	attemptCtx, touch, mapErr, done := p.idleContext(ctx, time.Time{})
	defer done()
	req, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, obj.url.String(), nil)
	if err != nil {
		return fmt.Errorf("storage session: build storage request: %w", err)
	}
	for name, values := range obj.headers {
		for _, v := range values {
			req.Header.Add(name, v)
		}
	}
	resp, err := p.storage.Do(req)
	if err != nil {
		return mapErr(newStorageTransportError("request", err))
	}
	touch()
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		p.refusals.succeeded()
	case isRedirect(resp.StatusCode):
		return sessionErr("storage answered a download with a redirect (status %d); redirects are not followed", resp.StatusCode)
	default:
		statusErr := newStorageStatusError(resp)
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		return p.refusals.refused(key, false, statusErr)
	}
	if err := sink(&progressReader{r: resp.Body, onRead: touch}); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("storage session: download cancelled: %w", ctx.Err())
		}
		if mapped := mapErr(err); mapped != err {
			return mapped
		}
		return newStorageTransportError("body read", err)
	}
	return nil
}

// --- list / delete ---

// List returns every key under prefix, which must be this session's
// snapshot prefix or a sub-prefix of it (a missing trailing "/" is added).
func (p *WriteProvider) List(prefix string) ([]string, error) {
	root := "snapshots/" + p.SnapshotID() + "/"
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	if !strings.HasPrefix(prefix, root) {
		return nil, sessionErr("listing %q is outside the snapshot this session writes", prefix)
	}
	for _, seg := range strings.Split(strings.TrimSuffix(prefix, "/"), "/") {
		if seg == "" || seg == "." || seg == ".." {
			return nil, sessionErr("listing prefix %q is malformed", prefix)
		}
	}
	ctx, stop := p.merge(p.base)
	defer stop()
	var keys []string
	var token *string
	for page := 0; ; page++ {
		if page >= maxListPages {
			return nil, sessionErr("listing %q did not end", prefix)
		}
		body := map[string]any{"prefix": prefix}
		if token != nil {
			body["continuationToken"] = *token
		}
		var out struct {
			Keys      []string `json:"keys"`
			NextToken *string  `json:"nextToken"`
		}
		if err := p.call(ctx, "objects:list", body, &out); err != nil {
			return nil, err
		}
		for _, k := range out.Keys {
			if !strings.HasPrefix(k, prefix) {
				return nil, sessionErr("listing returned a key outside the requested prefix")
			}
			keys = append(keys, k)
		}
		if out.NextToken == nil || *out.NextToken == "" {
			return keys, nil
		}
		token = out.NextToken
	}
}

// Delete removes one key under this session's snapshot.
func (p *WriteProvider) Delete(remotePath string) error {
	return p.deleteContext(p.base, remotePath)
}

func (p *WriteProvider) deleteContext(ctx context.Context, key string) error {
	if err := p.checkWritable(key); err != nil {
		return err
	}
	ctx, stop := p.merge(ctx)
	defer stop()
	var out struct {
		Deleted []string `json:"deleted"`
		Denied  []struct {
			Key  string `json:"key"`
			Code string `json:"code"`
		} `json:"denied"`
		Failed []struct {
			Key  string `json:"key"`
			Code string `json:"code"`
		} `json:"failed"`
	}
	if err := p.call(ctx, "objects:delete", map[string]any{"keys": []string{key}}, &out); err != nil {
		return err
	}
	for _, d := range out.Denied {
		if d.Key == key {
			return &controlError{op: "objects:delete", status: http.StatusForbidden, code: d.Code}
		}
	}
	for _, f := range out.Failed {
		if f.Key == key {
			return sessionErr("storage could not delete %s (%s)", key, f.Code)
		}
	}
	return nil
}

// DigestStorageIdentity deliberately excludes BackupIdentity's config
// fallback. Two sessions without a storage identity may use different stores.
func (p *WriteProvider) DigestStorageIdentity() string {
	if p.desc.StorageIdentity == "" {
		return ""
	}
	// The same bucket can return different ETags under different encryption
	// plans. The helper hashes this tuple before naming the cache file.
	p.mu.Lock()
	defer p.mu.Unlock()
	return fmt.Sprintf("%q %q %q", p.desc.StorageIdentity, p.sseAlgorithm, p.sseKMSKeyID)
}

// CanHead is independent of digest_put for an ordinary run checking an
// earlier helper's signed upload.
func (p *WriteProvider) CanHead() bool { return hasCapability(p.desc.Capabilities, "head") }

// CanWriteManifestSegments reports whether the server accepts a manifest
// stored in parts. A session without it stays valid for smaller backups.
func (p *WriteProvider) CanWriteManifestSegments() bool {
	return hasCapability(p.desc.Capabilities, CapabilityManifestSegments)
}

// DigestCapable describes the broker only. EnableDigests is a separate,
// explicit step after the destination has proved each kind of upload.
func (p *WriteProvider) DigestCapable() bool {
	return hasCapability(p.desc.Capabilities, "digest_put") && p.CanHead()
}

func (p *WriteProvider) EnableDigests(single, multipart string) error {
	if !p.DigestCapable() || (single == "" && multipart == "") || (single != "" && single != "A" && single != "B") || (multipart != "" && multipart != "A") {
		return sessionErr("invalid or unavailable upload digest tier")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.singleTier, p.multipartTier = single, multipart
	return nil
}

func (p *WriteProvider) DigestsEnabled() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.singleTier != "" || p.multipartTier != ""
}

type evidenceKey struct{}

// WithUploadEvidence sends the successful upload's journal receipt to fn
// synchronously. Keep it with that worker's result, separate from the file's
// SHA-256 in providers.UploadDigest. No per-file state accumulates here.
func (p *WriteProvider) WithUploadEvidence(ctx context.Context, fn func(tier, digest string)) context.Context {
	return context.WithValue(ctx, evidenceKey{}, fn)
}

func reportEvidence(ctx context.Context, tier, digest string) {
	if fn, _ := ctx.Value(evidenceKey{}).(func(string, string)); fn != nil {
		fn(tier, digest)
	}
}

// bind hashes just the range to be signed, with bounded memory even for
// multi-GiB parts. MD5 is solely S3 Content-MD5, never a manifest checksum.
func (r *writeRequest) bind(ctx context.Context, src io.Reader, tier string, wrong bool) (providers.UploadDigest, error) {
	sha := sha256.New()
	var dst io.Writer = sha
	var md hash.Hash
	if tier == "B" {
		md = md5.New()
		dst = io.MultiWriter(sha, md)
	}
	n, err := io.CopyN(dst, &ctxReader{ctx: ctx, r: src}, *r.Size)
	if err != nil {
		return providers.UploadDigest{}, fmt.Errorf("hash upload range: %w", err)
	}
	sum := sha.Sum(nil)
	d := providers.UploadDigest{SHA256: hex.EncodeToString(sum), Size: n}
	if md != nil {
		sum = md.Sum(nil)
	}
	if wrong {
		sum[0] ^= 1
	}
	encoded := base64.StdEncoding.EncodeToString(sum)
	if md != nil {
		r.MD5 = encoded
	} else {
		r.SHA256 = encoded
	}
	return d, nil
}

func (p *WriteProvider) boundPut(ctx context.Context, file io.ReaderAt, key string, size int64, tier string, wrong bool) (providers.UploadDigest, error) {
	r := writeRequest{Method: http.MethodPut, Key: key, Size: &size}
	obj, d, err := p.resolveBound(ctx, &r, file, 0, size, tier, wrong)
	if err != nil {
		return providers.UploadDigest{}, err
	}
	if err := p.checkEncryption(obj.headers); err != nil {
		return providers.UploadDigest{}, err
	}
	body := &hashingReader{r: io.NewSectionReader(file, 0, size), h: sha256.New(), onRead: providers.UploadProgressFunc(ctx)}
	attempt, touch, mapErr, done := p.idleContext(ctx, obj.expiresAt)
	defer done()
	started := time.Now()
	_, err = p.sendPut(attempt, obj, key, body, size, touch)
	sum := r.SHA256
	if tier == "B" {
		sum = r.MD5
	}
	if err != nil {
		err = mapErr(err)
		var transport *storageTransportError
		// A proxy may return a 5xx after the store committed the PUT.
		// Check before retrying, including on non-conditional stores.
		existing := false
		ambiguous := errors.As(err, &transport)
		if status, ok := errors.AsType[*storageStatusError](err); ok {
			existing = status.status == http.StatusPreconditionFailed
			ambiguous = existing ||
				(status.status >= 500 && isRetryableStatus(status.status))
		}
		if wrong || ctx.Err() != nil || !ambiguous {
			return providers.UploadDigest{}, err
		}
		same, headErr := p.matchesDigest(ctx, key, size, tier, sum, existing)
		if headErr != nil {
			return providers.UploadDigest{}, headErr
		}
		if !same {
			return providers.UploadDigest{}, err
		}
		// A precondition failure may arrive before storage reads the
		// body. HEAD then proves the planned bytes, not the current file.
		// Recheck the source before accepting that earlier upload.
		current := writeRequest{Size: &size}
		actual, readErr := current.bind(ctx, io.NewSectionReader(file, 0, size), tier, false)
		if readErr != nil {
			return providers.UploadDigest{}, readErr
		}
		if actual != d {
			return providers.UploadDigest{}, sessionErr("source changed during digest-bound upload")
		}
		if existing {
			reportRecovery(ctx, proofMethod(tier))
		}
	} else {
		p.recordThroughput(size, time.Since(started))
		if body.digest() != d {
			return providers.UploadDigest{}, sessionErr("source changed during digest-bound upload")
		}
	}
	reportEvidence(ctx, tier, sum)
	return d, nil
}

func (p *WriteProvider) matchesDigest(ctx context.Context, key string, size int64, tier, digest string, requireAnswer bool) (bool, error) {
	var matches map[string]bool
	var err error
	if requireAnswer {
		matches, err = p.checkConflict(ctx, key, conflictProof{size, tier, digest})
	} else {
		matches, err = p.checkDigests(ctx, []string{key}, func(string) (int64, string, string) { return size, tier, digest }, false, false)
	}
	if _, ok := matches[key]; requireAnswer && !ok && err == nil {
		return false, sessionErr("Breeze could not verify the existing object after retrying. It was left unchanged. Retry the backup.")
	}

	return matches[key], err
}

// CheckDigests uses bounded parallel HEAD batches. All requests are under
// the current reservation. Only a positive match permits reuse. A failed
// batch leaves its entries false unless the session or caller stopped.
func (p *WriteProvider) CheckDigests(ctx context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	return p.checkDigests(ctx, keys, expected, false, false)
}

// CheckSeedDigests omits keys in failed HEAD batches so streaming seed
// resume can distinguish an incomplete check from a completed mismatch.
func (p *WriteProvider) CheckSeedDigests(ctx context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	return p.checkDigests(ctx, keys, expected, true, true)
}

func (p *WriteProvider) checkDigests(ctx context.Context, keys []string, expected func(string) (int64, string, string), seedLookahead, omitIncomplete bool) (map[string]bool, error) {
	return p.checkHeads(ctx, keys, expected, seedLookahead, omitIncomplete, nil)
}

func (p *WriteProvider) checkHeads(ctx context.Context, keys []string, expected func(string) (int64, string, string), seedLookahead, omitIncomplete bool, capture map[string]recoveryHead) (map[string]bool, error) {
	ctx, stop := p.merge(ctx)
	defer stop()
	results := make(map[string]bool, len(keys))
	requested := make([]string, 0, len(keys))
	for _, key := range keys {
		if _, seen := results[key]; !seen && p.CanHead() && p.ownsKey(key) {
			requested = append(requested, key)
		}
		results[key] = false
	}
	keys = requested
	for len(keys) > 0 {
		var wg sync.WaitGroup
		var mu sync.Mutex
		var first error
		for i := 0; i < 4 && len(keys) > 0; i++ {
			n := min(len(keys), p.desc.MaxBatch)
			batch := keys[:n]
			keys = keys[n:]
			wg.Go(func() {
				body := headBody{Keys: batch, seedLookahead: seedLookahead}
				if capture != nil {
					body.capture = make(map[string]recoveryHead, len(batch))
				}
				matches, err := p.headBatch(ctx, body, expected)
				mu.Lock()
				defer mu.Unlock()
				if first == nil && (seedLimit(err) || errors.Is(err, ErrSessionUnavailable) || errors.Is(err, providers.ErrDestinationRefused)) {
					first = err
					stop()
				}
				if omitIncomplete {
					for _, k := range batch {
						delete(results, k)
					}
				}
				if capture != nil {
					for k := range matches {
						if h, ok := body.capture[k]; ok {
							capture[k] = h
						}
					}
				}
				maps.Copy(results, matches)
			})
		}
		wg.Wait()
		if first != nil {
			return nil, first
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return results, ctx.Err()
}

func (p *WriteProvider) headBatch(ctx context.Context, body headBody, expected func(string) (int64, string, string)) (map[string]bool, error) {
	// Retry only unanswered keys once. Transport and 5xx retries (except
	// 502) are already handled by callWithHeader.
	matches, err := p.headAttempt(ctx, body, expected)
	if err != nil && !isControlError(err, http.StatusBadGateway, "") {
		return nil, err
	}
	if len(matches) == len(body.Keys) {
		return matches, nil
	}
	var pending []string
	for _, k := range body.Keys {
		if _, ok := matches[k]; !ok {
			pending = append(pending, k)
		}
	}
	if err := retrySleep(ctx, retryInitialDelay); err != nil {
		return matches, err
	}
	body.Keys = pending
	retried, err := p.headAttempt(ctx, body, expected)
	if matches == nil {
		return retried, err
	}
	maps.Copy(matches, retried)
	return matches, err
}

// HeadTimeouts counts individual timed-out object checks, including retries.
func (p *WriteProvider) HeadTimeouts() int64 { return p.headTimeouts.Load() }

func (p *WriteProvider) headAttempt(ctx context.Context, body headBody, expected func(string) (int64, string, string)) (map[string]bool, error) {
	var wire struct {
		Objects, Denied []json.RawMessage
	}
	if err := p.call(ctx, "objects:head", body, &wire); err != nil {
		return nil, err
	}
	keys := body.Keys
	matches := make(map[string]bool, len(keys))
	wanted := make(map[string]bool, len(keys))
	for _, key := range keys {
		wanted[key] = true
	}
	// Decode each entry separately so malformed evidence cannot invalidate
	// another key. Any denial (including forbidden and not_found), duplicate
	// or missing response leaves the corresponding key unproved.
	seen := make(map[string]bool, len(keys))
	for _, raw := range wire.Denied {
		var denied struct{ Key, Code string }
		if json.Unmarshal(raw, &denied) == nil && wanted[denied.Key] {
			if denied.Code == "timeout" {
				p.headTimeouts.Add(1)
			}
			if denied.Code == "not_found" && !seen[denied.Key] {
				matches[denied.Key] = false
			} else {
				delete(matches, denied.Key)
			}
			seen[denied.Key] = true
		}
	}
	for _, raw := range wire.Objects {
		var obj struct {
			Key          string
			Size         *int64
			SHA256, ETag string
		}
		err := json.Unmarshal(raw, &obj)
		if !wanted[obj.Key] {
			continue
		}
		if seen[obj.Key] {
			delete(body.capture, obj.Key)
			delete(matches, obj.Key)
			continue
		}
		seen[obj.Key] = true
		if err != nil || obj.Size == nil || *obj.Size < 0 {
			continue
		}
		h := recoveryHead{*obj.Size, obj.SHA256, obj.ETag}
		if body.capture != nil && expected == nil {
			body.capture[obj.Key] = h
			matches[obj.Key] = true
			continue
		}
		size, tier, digest := expected(obj.Key)
		if body.capture != nil && size == h.size && !h.usableForConflict(tier, digest) {
			// The object exists, but only read-back can resolve this conflict.
			body.capture[obj.Key] = h
			matches[obj.Key] = false
			continue
		}
		// A probe asks whether the store exposes the digest at all.
		// For an existing proof a missing digest leaves the check incomplete.
		if !body.probe && size == *obj.Size && ((tier == "A" && obj.SHA256 == "") || (tier == "B" && obj.ETag == "")) {
			continue
		}
		matches[obj.Key] = h.matches(size, tier, digest)
	}
	return matches, nil
}

// Both journal checks and fresh source measurements use the same proof.
func (h recoveryHead) matches(size int64, tier, digest string) bool {
	if size != h.size || digest == "" || strings.ContainsAny(digest, "\r\n") {
		return false
	}
	switch tier {
	case "A":
		base, count, multi := strings.Cut(digest, "-")
		raw, err := base64.StdEncoding.Strict().DecodeString(base)
		n, _ := strconv.Atoi(count)
		return err == nil && len(raw) == sha256.Size && (!multi || n >= 1 && n <= maxMultipartParts && strconv.Itoa(n) == count) && h.checksum == digest
	case "B":
		raw, err := base64.StdEncoding.Strict().DecodeString(digest)
		etag := h.etag
		if len(etag) >= 2 && etag[0] == '"' && etag[len(etag)-1] == '"' {
			etag = etag[1 : len(etag)-1]
		}
		return err == nil && len(raw) == md5.Size && strings.EqualFold(etag, hex.EncodeToString(raw))
	}
	return false
}

// ProbeDigests proves the positive and negative cases independently for
// each upload kind. A one-part multipart upload exercises S3's composite
// checksum without having to send a full non-final part.
func (p *WriteProvider) ProbeDigests(ctx context.Context) (single, multipart string, err error) {
	if !p.DigestCapable() {
		return "", "", sessionErr("digest probe unavailable")
	}
	ctx, stop := p.merge(ctx)
	defer stop()
	for _, tier := range []string{"A", "B"} {
		ok, err := p.probeTier(ctx, tier, false)
		if err != nil {
			return "", "", err
		}
		if ok && single == "" {
			single = tier
		}
	}
	ok, err := p.probeTier(ctx, "A", true)
	if err != nil {
		return "", "", err
	}
	if ok {
		multipart = "A"
	}
	// Best-effort cleanup of the final probe (delete or multipart abort)
	// may itself have discovered a revoked session.
	if err := p.sessionLost(); err != nil {
		return "", "", err
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	return single, multipart, nil
}

func (p *WriteProvider) probeTier(ctx context.Context, tier string, multi bool) (bool, error) {
	data := make([]byte, 32)
	rand.Read(data)
	for _, wrong := range []bool{false, true} {
		var nonce [16]byte
		rand.Read(nonce[:])
		key := "snapshots/" + p.SnapshotID() + "/digest-probe/" + hex.EncodeToString(nonce[:])
		if err := p.checkWritable(key); err != nil {
			return false, err
		}
		var sum string
		uploadCtx := p.WithUploadEvidence(ctx, func(_, digest string) { sum = digest })
		var err error
		if multi {
			_, err = p.uploadParts(uploadCtx, bytes.NewReader(data), key, int64(len(data)), 0, partSigning{bound: true, probe: true, wrong: wrong})
		} else {
			_, err = p.boundPut(uploadCtx, bytes.NewReader(data), key, int64(len(data)), tier, wrong)
		}
		var status *storageStatusError
		if errors.As(err, &status) && !isRetryableStatus(status.status) {
			// A definitive store refusal disqualifies only this tier and
			// upload kind. Only BadDigest proves enforcement on the negative test.
			return wrong && status.status == http.StatusBadRequest && status.code == "BadDigest", nil
		}
		if err != nil {
			return false, err
		}
		if wrong {
			if !multi {
				_ = p.deleteContext(ctx, key)
			}
			return false, nil
		}
		// A transient HEAD failure must not be cached as lack of support.
		matches, err := p.headBatch(ctx, headBody{Keys: []string{key}, probe: true}, func(string) (int64, string, string) {
			return int64(len(data)), tier, sum
		})
		_ = p.deleteContext(ctx, key)
		if _, ok := matches[key]; err == nil && !ok {
			return false, sessionErr("Breeze could not finish checking backup verification support. Retry the backup.")
		}
		if err != nil || !matches[key] {
			return false, err
		}
	}
	return true, nil
}
