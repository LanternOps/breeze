package desktop

import (
	"errors"
	"log/slog"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// inputThread is the one OS thread of the process that injects remote input
// and holds the local-input block (Windows).
//
// Windows ties three things to a thread: the desktop SendInput reaches, the
// ownership of BlockInput, and the right to send input while that block is on.
// Every session's injections, BlockInput and the switch to the current input
// desktop therefore run here. The sessions keep their own SafeInput worker,
// and with it their order; this thread takes one job at a time from all of
// them, a release of the block first.
//
// The goroutine never unlocks its OS thread, so the thread ends with it, and
// Windows lifts the block of a thread that ends. That is the last resort when
// a release is not confirmed: the thread is given up and a new one takes over
// (retire). Nothing here is Windows-specific except inputThreadOS, so the
// tests run against a model of the Windows rules.
type inputThread struct {
	newOS  func() inputThreadOS
	onLost func(error) // the block could not be set again; set before first use
	timing inputThreadTiming

	opMu sync.Mutex // one block, unblock or pause at a time

	mu        sync.Mutex
	cur       *inputWorker // nil until first use
	lingering int          // given-up threads that have not ended yet
	block     inputBlockState
	owed      []owedRelease // see input_thread_release.go

	ended chan struct{} // buffered(1): a given-up thread has ended
}

// inputBlockState is guarded by inputThread.mu. Only the current worker, or
// the caller that waits for it, changes it.
type inputBlockState struct {
	on     bool // the manager wants the block
	lifted bool // confirmed: no thread of ours blocks input
	// notBefore holds a pause for Ctrl+Alt+Del. Zero once another desktop was
	// seen.
	notBefore time.Time
	refused   int // checks in a row that could not set a lifted block again
	// request numbers the calls that switch the block on or off. One that ran
	// out of time must not take effect later.
	request uint64
}

// inputThreadOS is what the thread asks of Windows. Every call is made on the
// input thread, and each thread gets its own value.
type inputThreadOS interface {
	// OnMainThread reports whether this is the process's main thread, which Go
	// does not end with a locked goroutine.
	OnMainThread() bool
	// SyncDesktop attaches the thread to the current input desktop. Without
	// force it may skip a check made a moment ago.
	SyncDesktop(force bool)
	// NormalDesktop reports whether the input desktop is the user's own one.
	// known is false when it cannot be read.
	NormalDesktop() (normal, known bool)
	// BlockInput is user32!BlockInput. The thread must be on the current input
	// desktop to set the block, so SyncDesktop(true) comes first.
	BlockInput(on bool) bool
	// Close frees what SyncDesktop opened. Only for a thread that is about to
	// end and does not hold the block.
	Close()
}

type inputThreadTiming struct {
	answer time.Duration // how long a block or release waits for the thread
	settle time.Duration // extra time for a given-up thread to end
	inject time.Duration // how long one injection may hold up those that wait
	check  time.Duration // how often the block is checked while it is on
	sas    time.Duration // shortest pause of the block for Ctrl+Alt+Del
	sasMax time.Duration // longest wait for Ctrl+Alt+Del to be sent
}

var defaultInputThreadTiming = inputThreadTiming{
	answer: 2 * time.Second,
	settle: time.Second,
	inject: 10 * time.Second,
	check:  time.Second,
	sas:    5 * time.Second,
	sasMax: 30 * time.Second,
}

const (
	// maxLingeringInputThreads bounds the threads that hang in a system call.
	// At the bound the current thread is kept.
	maxLingeringInputThreads = 8
	// maxBlockRefusals is how many checks in a row may fail to set a lifted
	// block again before it counts as lost.
	maxBlockRefusals = 5
	// maxReplacements is how many threads one release may give up.
	maxReplacements = 2
	inputSettleStep = 10 * time.Millisecond
)

var (
	errInputThreadNoAnswer = errors.New("the input thread did not answer")
	errInputThreadRetired  = errors.New("the input thread was replaced")
	errDesktopUnknown      = errors.New("the current input desktop cannot be read")
	errBlockRefused        = errors.New("local input was not blocked: Windows refused it")
	errBlockNotOurs        = errors.New("local input is blocked by something else")
	errReleaseUnconfirmed  = errors.New("the release of local input was not confirmed")
	errBlockLost           = errors.New("local input is no longer blocked: Windows did not accept the block again")
)

func newInputThread(newOS func() inputThreadOS) *inputThread {
	return &inputThread{
		newOS:  newOS,
		timing: defaultInputThreadTiming,
		block:  inputBlockState{lifted: true},
		ended:  make(chan struct{}, 1),
	}
}

// inputWorker is one generation of the thread.
type inputWorker struct {
	t      *inputThread
	jobs   chan *inputThreadJob // unbuffered: a job is received only to be run
	urgent chan *inputThreadJob // same; always taken first
	quit   chan struct{}        // closed when the thread is given up
	exited chan struct{}
	busy   atomic.Int64 // start of the current job or check in Unix ns, 0 when idle

	os    inputThreadOS // worker goroutine only
	holds bool          // worker goroutine only: this thread may own the block
}

type inputThreadJob struct {
	run   func(w *inputWorker) error
	done  chan error   // buffered(1)
	state atomic.Int32 // jobWaiting until the injection itself starts
}

const (
	jobWaiting int32 = iota
	jobStarted
	jobDropped // the caller takes it to another thread
)

func (t *inputThread) startWorkerLocked() *inputWorker {
	w := &inputWorker{
		t:      t,
		jobs:   make(chan *inputThreadJob),
		urgent: make(chan *inputThreadJob),
		quit:   make(chan struct{}),
		exited: make(chan struct{}),
	}
	t.cur = w
	go rtcguard.Func("input thread", w.run)()
	return w
}

func (t *inputThread) current() *inputWorker {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur == nil {
		return t.startWorkerLocked()
	}
	return t.cur
}

// retire gives w up: it runs no further job, its OS thread ends as soon as its
// goroutine can return, and a new thread takes over at once. False when too
// many given-up threads still hang.
func (t *inputThread) retire(w *inputWorker, reason error) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cur != w {
		return true
	}
	if t.lingering >= maxLingeringInputThreads {
		return false
	}
	t.lingering++
	close(w.quit)
	t.startWorkerLocked()
	slog.Warn("Input thread replaced", "reason", reason.Error())
	return true
}

func (w *inputWorker) retired() bool {
	select {
	case <-w.quit:
		return true
	default:
		return false
	}
}

func (w *inputWorker) run() { w.start(func() {}) }

// start serves on a thread other than the main one. placed is called once it
// has it.
func (w *inputWorker) start(placed func()) {
	runtime.LockOSThread() // never unlocked, except to give back the main thread
	os := w.t.newOS()
	if os.OnMainThread() {
		// Keep the main thread occupied until the worker has another one.
		elsewhere := make(chan struct{})
		go rtcguard.Func("input thread", func() { w.start(func() { close(elsewhere) }) })()
		<-elsewhere
		runtime.UnlockOSThread()
		placed()
		return
	}
	placed()
	w.serve(os)
}

func (w *inputWorker) serve(os inputThreadOS) {
	w.os = os
	defer func() {
		w.t.mu.Lock()
		if w.retired() {
			w.t.lingering--
		}
		w.t.mu.Unlock()
		close(w.exited)
	}()

	w.loop()
	// The handle of a desktop cannot be closed while the thread is on it, and
	// the thread stays on it while it holds the block. A thread that never gets
	// here keeps its handle; maxLingeringInputThreads bounds those.
	lifted := !w.holds || os.BlockInput(false)
	select {
	case w.t.ended <- struct{}{}:
	default:
	}
	if lifted {
		os.Close()
	}
}

// loop runs jobs and checks until the thread is given up.
func (w *inputWorker) loop() {
	var ticker *time.Ticker
	defer func() {
		if ticker != nil {
			ticker.Stop()
		}
	}()
	for {
		if w.retired() {
			return
		}
		w.busySince(w.sendOwed) // a job or check may have found out about the block
		select {
		case j := <-w.urgent:
			w.do(j)
			continue
		default:
		}
		// A block is switched on by a job of this thread, so it is seen here.
		var check <-chan time.Time
		if w.t.blockOn() {
			if ticker == nil {
				ticker = time.NewTicker(w.t.timing.check)
			}
			check = ticker.C
		} else if ticker != nil {
			ticker.Stop()
			ticker = nil
		}
		select {
		case <-w.quit:
			return
		case j := <-w.urgent:
			w.do(j)
		case j := <-w.jobs:
			w.do(j)
		case <-check:
			w.busySince(w.checkBlock)
		case <-w.t.ended:
			w.busySince(w.settle)
		}
	}
}

// busySince runs fn, which counts as hanging when it takes too long.
func (w *inputWorker) busySince(fn func()) {
	w.busy.Store(time.Now().UnixNano())
	fn()
	w.busy.Store(0)
}

func (w *inputWorker) do(j *inputThreadJob) {
	if w.retired() {
		j.done <- errInputThreadRetired
		return
	}
	var err error
	w.busySince(func() { err = j.run(w) })
	j.done <- err
}

func (t *inputThread) blockOn() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.block.on
}

// inject runs fn on the thread, attached to the current input desktop, and
// returns its error. Jobs of one caller run in call order. fn runs at most
// once: a job whose thread is given up first goes to the new thread.
func (t *inputThread) inject(fn func() error) error {
	_, err := t.injectLate(func(*inputWorker) error { return fn() })
	return err
}

// injectLate is inject. late reports that the thread was given up while fn ran
// on it, so that another thread may have set the block meanwhile.
func (t *inputThread) injectLate(fn func(w *inputWorker) error) (late bool, err error) {
	ticker := time.NewTicker(max(t.timing.inject/4, time.Millisecond))
	defer ticker.Stop()
	for {
		j := &inputThreadJob{done: make(chan error, 1)}
		j.run = func(w *inputWorker) error {
			w.os.SyncDesktop(false)
			w.settle()
			if w.retired() || !j.state.CompareAndSwap(jobWaiting, jobStarted) {
				return errInputThreadRetired
			}
			return fn(w)
		}
		w := t.current()
		if err := t.injectOn(w, j, ticker.C); !errors.Is(err, errInputThreadRetired) {
			return w.retired(), err
		}
	}
}

// injectOn returns errInputThreadRetired when w was given up before it ran j,
// and never will. A caller that waits for its turn gives a thread up that hangs;
// once its own injection runs, it waits for the end of it, also on a thread
// that was given up, so that its next one cannot arrive first.
func (t *inputThread) injectOn(w *inputWorker, j *inputThreadJob, tick <-chan time.Time) error {
	for sent := false; !sent; {
		select {
		case w.jobs <- j:
			sent = true
		case <-w.quit:
			return errInputThreadRetired
		case <-tick:
			t.retireIfStuck(w)
		}
	}
	select {
	case err := <-j.done:
		return err
	case <-w.quit:
		if j.state.CompareAndSwap(jobWaiting, jobDropped) {
			return errInputThreadRetired
		}
		return <-j.done
	}
}

// retireIfStuck replaces the thread when one job has held it for too long, so
// that one hanging call does not stop the input of every session.
func (t *inputThread) retireIfStuck(w *inputWorker) {
	since := w.busy.Load()
	if since != 0 && time.Since(time.Unix(0, since)) >= t.timing.inject {
		t.retire(w, errInputThreadNoAnswer)
	}
}

// runUrgent runs fn on w ahead of all injections. After errInputThreadNoAnswer
// fn may still run later, so the caller gives w up.
func (w *inputWorker) runUrgent(timeout time.Duration, fn func(w *inputWorker) error) error {
	j := &inputThreadJob{run: fn, done: make(chan error, 1)}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case w.urgent <- j:
	case <-w.quit:
		return errInputThreadRetired
	case <-timer.C:
		return errInputThreadNoAnswer
	}
	select {
	case err := <-j.done:
		return err
	case <-timer.C:
		return errInputThreadNoAnswer
	}
}
