package backup

import (
	"context"
	"io"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Reading ahead of the check pass. A job that continues another job's snapshot
// owes one read of the source and one check of the stored object for every
// entry without a record, and one at a time that is bound by round trips: at
// 15 ms each a store answers for 60 small files a second, slower than uploading
// them again.
//
// Workers do the reads, and only the reads. The traversal still decides entry
// by entry in the order of the plan (resumeVerifier.reusable): it takes the
// result of a read where it used to make one, and it alone writes the journal.
// A result belongs to one position of the traversal and is never used for
// another. An entry nothing was read for is read by the traversal itself.
//
// What is held in memory: up to three windows of file names, and for the entries
// ahead of the traversal a result of fixed size. The second bound is wide so that
// the small files behind a large one go on being checked while it is read.
const (
	// resumeCheckWorkers is how many small files are checked at once. More
	// than uploadConcurrency, because a check sends nothing and holds no
	// staging space.
	resumeCheckWorkers = 16
	// resumeCheckWindow and resumeCheckWindowBytes bound one plan of reads.
	resumeCheckWindow      = 2000
	resumeCheckWindowBytes = 4 << 30
	// resumeCheckAhead bounds how many entries are looked at ahead of the
	// traversal, and with it the results waiting to be taken in order.
	resumeCheckAhead = 1 << 16
)

// resumeCheckLargeFile is the size from which one separate worker checks files,
// one after the other: bandwidth bounds those, and they must not take the
// workers away from the small ones. A variable for tests.
var resumeCheckLargeFile int64 = 32 << 20

type sourceCheck uint8

const (
	sourceNotRead sourceCheck = iota
	sourceMatches
	sourceChanged
	sourceUnreadable
)

type proofCheck uint8

const (
	proofNotChecked proofCheck = iota
	proofHolds
	proofFails
)

// checkResult is what the workers learned about the entry at one position. The
// worker owns it until done is set under the lock, the traversal afterwards.
type checkResult struct {
	position          uint64
	started, finished int64 // Unix nanoseconds
	err               error // of the source when it is unreadable, else of the stored object
	stored            storedObjectCheck
	source            sourceCheck
	proof             proofCheck // verdict on a seed upload's proof
	storedRead        bool       // stored and err are an answer
	skipped, done     bool
}

type checkTask struct {
	result    *checkResult
	source    string // file to read
	key       string // name of the entry
	path      string // object to check
	checksum  string
	size      int64
	hash      bool            // the source has to be read
	read      bool            // the object has to be read
	proof     *uploadEvidence // HEAD may answer for the object
	seedProof bool            // HEAD decides, as for every seed upload
}

type resumeChecks struct {
	v        *resumeVerifier
	provider providers.BackupProvider
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	windows  chan []*checkTask
	small    chan *checkTask
	large    chan *checkTask
	wake     chan struct{}

	mu    sync.Mutex
	ended error // what ends the whole run, see endsRun

	// Only the traversal touches the rest.
	next             func() (journalEntryLine, bool)
	carry            *journalEntryLine
	finished         bool
	planned          uint64 // position of the last line looked at
	scanned, visited int
	results          []*checkResult
}

func (v *resumeVerifier) startChecks(ctx context.Context, provider providers.BackupProvider, next func() (journalEntryLine, bool)) *resumeChecks {
	c := &resumeChecks{
		v: v, provider: provider, next: next,
		windows: make(chan []*checkTask, 1),
		small:   make(chan *checkTask, resumeCheckWorkers),
		large:   make(chan *checkTask, resumeCheckWindow),
		wake:    make(chan struct{}, 1),
	}
	c.ctx, c.cancel = context.WithCancel(ctx)
	c.wg.Go(c.dispatch)
	for range resumeCheckWorkers {
		c.wg.Go(func() { c.work(c.small) })
	}
	c.wg.Go(func() { c.work(c.large) })
	return c
}

// stop joins every worker. Nothing reads a source or an object after it.
func (c *resumeChecks) stop(failed bool) {
	if failed {
		c.cancel()
	}
	close(c.windows)
	c.wg.Wait()
	c.cancel()
}

func (c *resumeChecks) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *resumeChecks) end(err error) {
	c.mu.Lock()
	if c.ended == nil {
		c.ended = err
	}
	c.mu.Unlock()
	c.signal()
}

func (c *resumeChecks) over() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ended != nil || c.ctx.Err() != nil
}

// plan looks at the next window of the journal, unless one is already waiting.
// It runs on the traversal's goroutine: both cursors read the same spool.
func (c *resumeChecks) plan() error {
	if c.finished || len(c.windows) > 0 {
		return nil
	}
	var tasks []*checkTask
	var reads int
	var size int64
	now := time.Now()
	for reads < resumeCheckWindow && size < resumeCheckWindowBytes && len(tasks) < resumeCheckWindow && c.scanned-c.visited < resumeCheckAhead {
		var line journalEntryLine
		if c.carry != nil {
			line, c.carry = *c.carry, nil
		} else {
			var more bool
			if line, more = c.next(); !more {
				c.finished = true
				break
			}
		}
		t := c.task(line, now)
		if t != nil && t.read {
			// A single oversized file still needs its own window.
			if reads > 0 && t.size > resumeCheckWindowBytes-size {
				c.carry = &line
				break
			}
			reads++
			size += max(0, t.size)
		}
		c.scanned++
		c.planned = line.position
		if t != nil {
			tasks = append(tasks, t)
			c.results = append(c.results, t.result)
		}
	}
	if len(tasks) > 0 {
		c.windows <- tasks
	}
	return c.v.replayErr
}

// task says what reusable will need to know about line, or nil when its records
// already answer.
func (c *resumeChecks) task(line journalEntryLine, now time.Time) *checkTask {
	v, e := c.v, line.SnapshotFile
	if e.Checksum == "" || line.source == "" {
		return nil
	}
	rec, standing := v.standing(line.Verification, e)
	t := &checkTask{source: line.source, key: journalEntryKey(e), path: e.BackupPath, checksum: e.Checksum, size: e.Size, hash: !standing}
	if e.BackupPath != "" && !line.tainted && !isReferenceEntry(e, v.snapshotID) {
		if v.checker != nil && line.Verification != nil && line.Verification.Upload != nil {
			t.proof, t.seedProof = line.Verification.Upload, true
		} else if !standing || !storedCheckFresh(rec, now) {
			t.read = true
			if v.checker != nil {
				t.proof = line.ordinaryProof
			}
		}
	}
	if !t.hash && !t.read && t.proof == nil {
		return nil
	}
	t.result = &checkResult{position: line.position}
	return t
}

// visit makes sure the lookahead has passed the entry the traversal is at.
func (c *resumeChecks) visit(ctx context.Context, position uint64) error {
	for {
		if err := c.plan(); err != nil {
			return err
		}
		if c.finished || c.planned >= position {
			c.visited++
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-c.wake:
		}
	}
}

// take waits for what was read for position, and plans further reads meanwhile.
// It returns nil when nothing was. An error ends the pass: errBackupStopped for
// a stop, anything else for the reason the run cannot go on. The entries before
// a dead session's first refusal keep their results, those after it do not wait
// for the reads still in flight.
func (c *resumeChecks) take(ctx context.Context, position uint64) (*checkResult, error) {
	if c == nil {
		return nil, nil
	}
	for len(c.results) > 0 && c.results[0].position < position {
		c.drop()
	}
	if len(c.results) == 0 || c.results[0].position != position {
		return nil, nil
	}
	r := c.results[0]
	for {
		c.mu.Lock()
		done, ended := r.done, c.ended
		c.mu.Unlock()
		if done && !r.skipped {
			c.drop()
			return r, nil
		}
		if ctx.Err() != nil || c.ctx.Err() != nil {
			return nil, errBackupStopped
		}
		if ended != nil {
			return nil, ended
		}
		if err := c.plan(); err != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
		case <-c.wake:
		}
	}
}

func (c *resumeChecks) drop() {
	c.results[0] = nil
	c.results = c.results[1:]
}

// dispatch hands the windows to the workers in order. It authorizes the reads of
// a window only once it handed out everything before it: a new plan replaces the
// provider's previous one, and a read without a plan costs a call of its own. The
// large files still waiting for their worker are planned again.
func (c *resumeChecks) dispatch() {
	defer close(c.small)
	defer close(c.large)
	var waiting []*checkTask // handed to the large worker, the last len(c.large) not started
	for tasks := range c.windows {
		c.signal()
		if c.over() {
			c.skip(tasks)
			continue
		}
		if err := c.checkProofs(tasks); err != nil {
			c.end(err)
			c.skip(tasks)
			continue
		}
		waiting = slices.Clone(waiting[len(waiting)-min(len(waiting), len(c.large)):])
		var keys []string
		for _, t := range slices.Concat(waiting, tasks) {
			if t.read {
				keys = append(keys, t.path)
			}
		}
		if len(keys) > 0 {
			providers.PrepareDownloads(unwrapProvider(c.provider), keys)
		}
		for i, t := range tasks {
			queue := c.small
			if t.size >= resumeCheckLargeFile {
				queue = c.large
				waiting = append(waiting, t)
			}
			select {
			case queue <- t:
			case <-c.ctx.Done():
				c.skip(tasks[i:])
			}
			if c.ctx.Err() != nil {
				break
			}
		}
	}
}

func (c *resumeChecks) skip(tasks []*checkTask) {
	c.mu.Lock()
	for _, t := range tasks {
		t.result.skipped, t.result.done = true, true
	}
	c.mu.Unlock()
	c.signal()
}

// checkProofs asks the store by HEAD about the objects whose upload it confirmed,
// a batch of keys per call. For an ordinary upload only a yes counts: without one
// the object is read back, as if there were no proof.
func (c *resumeChecks) checkProofs(tasks []*checkTask) error {
	want := make(map[string]streamDigestRequest)
	var keys []string
	request := func(t *checkTask) streamDigestRequest {
		return streamDigestRequest{t.key, t.path, t.size, *t.proof}
	}
	for _, t := range tasks {
		if t.proof == nil {
			continue
		}
		// Never transfer a verdict to another entry that names the same object.
		if _, taken := want[t.path]; !taken {
			want[t.path] = request(t)
			keys = append(keys, t.path)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	verdicts, err := c.v.checkWindow(c.ctx, keys, want)
	if err != nil {
		if c.ctx.Err() == nil && endsRun(err) {
			return err
		}
		return nil
	}
	now := time.Now().UnixNano()
	for _, t := range tasks {
		if t.proof == nil {
			continue
		}
		verdict, ok := verdicts[request(t)]
		switch {
		case !ok || verdict.err != nil:
		case t.seedProof:
			t.result.proof = proofFails
			if verdict.match {
				t.result.proof = proofHolds
			}
		case verdict.match:
			t.read = false
			t.result.stored, t.result.storedRead, t.result.finished = storedCheckOK, true, now
		}
	}
	return nil
}

func (c *resumeChecks) work(queue <-chan *checkTask) {
	for t := range queue {
		skipped := c.over() || !c.check(t)
		c.mu.Lock()
		t.result.skipped, t.result.done = skipped, true
		c.mu.Unlock()
		c.signal()
	}
}

// check does the reads for one entry, the object only after the source matched.
// It reports false when the pass was stopped before it had an answer.
func (c *resumeChecks) check(t *checkTask) bool {
	r := t.result
	r.started = time.Now().UnixNano()
	if t.hash {
		sum, err := sha256WithOpener(t.source, func(name string) (io.ReadCloser, error) {
			f, err := c.v.openSource(name)
			if err != nil {
				return nil, err
			}
			return stoppableSource{f, c.ctx}, nil
		})
		switch {
		case c.ctx.Err() != nil:
			return false
		case err != nil:
			r.source, r.err = sourceUnreadable, err
			return true
		case sum != t.checksum:
			r.source = sourceChanged
			return true
		}
		r.source = sourceMatches
	}
	if t.read {
		check, err := readBackStoredObject(c.ctx, c.v.digester, SnapshotFile{BackupPath: t.path, Checksum: t.checksum, Size: t.size})
		if c.ctx.Err() != nil {
			return false
		}
		if err != nil && endsRun(err) {
			slog.Debug("a stored object could not be read, ending the check pass", "error", err.Error())
			c.end(err)
		}
		r.stored, r.err, r.storedRead, r.finished = check, err, true, time.Now().UnixNano()
	}
	return true
}

// stoppableSource ends a long read of a source file when the pass is stopped.
type stoppableSource struct {
	io.ReadCloser
	ctx context.Context
}

func (s stoppableSource) Read(b []byte) (int, error) {
	if err := s.ctx.Err(); err != nil {
		return 0, err
	}
	return s.ReadCloser.Read(b)
}
