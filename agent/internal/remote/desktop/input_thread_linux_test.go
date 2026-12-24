package desktop

import (
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeWindows follows the rules of Windows for blocked input, with the real
// thread ids of this process: a thread that ended is one the kernel no longer
// lists. That is why these tests run on Linux only.
type fakeWindows struct {
	mu       sync.Mutex
	owner    int    // thread that holds the block, 0 when nothing is blocked
	foreign  bool   // another program holds the block
	desktop  string // current input desktop
	attached map[int]string
	arrived  []string
	lost     []string        // sent while another thread held the block
	unfreed  map[string]bool // keys whose last event was a release lost that way
	threads  map[int]bool    // every thread that made an input call
	deaf     bool            // the owner's BlockInput(FALSE) fails
	refuse   bool            // BlockInput(TRUE) fails
	badSAS   int             // software Ctrl+Alt+Del while blocked
	releases []int           // len(arrived) at each BlockInput(FALSE)
	refusals int             // this many BlockInput(TRUE) fail on the normal desktop
	opened   map[int]bool    // threads with an open desktop handle

	hang      atomic.Pointer[chan struct{}] // SendInput waits for it to close
	hangSync  atomic.Pointer[chan struct{}] // the switch of the desktop does
	hangBlock atomic.Pointer[chan struct{}] // BlockInput(TRUE) does, before it returns
	hangFree  atomic.Pointer[chan struct{}] // BlockInput(FALSE) does, before it returns
	hangLift  atomic.Pointer[chan struct{}] // the owner's BlockInput(FALSE) does, before it lifts the block
	inHang    atomic.Int32
	hungAt    atomic.Pointer[atomic.Pointer[chan struct{}]] // the last of these where a thread hung
	delay     time.Duration                                 // per SendInput
}

func (f *fakeWindows) waitFor(p *atomic.Pointer[chan struct{}]) {
	if ch := p.Load(); ch != nil {
		f.inHang.Add(1)
		f.hungAt.Store(p)
		<-*ch
		f.inHang.Add(-1)
	}
}

func newFakeWindows() *fakeWindows {
	return &fakeWindows{desktop: "Default", attached: map[int]string{}, threads: map[int]bool{}, opened: map[int]bool{}, unfreed: map[string]bool{}}
}

// attachedTo returns the desktop of a thread. One that never switched is on the
// desktop of the process.
func (f *fakeWindows) attachedTo(tid int) string {
	if d, ok := f.attached[tid]; ok {
		return d
	}
	return "Default"
}

func threadAlive(tid int) bool {
	_, err := os.Stat(fmt.Sprintf("/proc/self/task/%d", tid))
	return err == nil
}

// blockedLocked applies "the block ends with its thread".
func (f *fakeWindows) blockedLocked() bool {
	if f.owner != 0 && !threadAlive(f.owner) {
		f.owner = 0
	}
	return f.owner != 0 || f.foreign
}

func (f *fakeWindows) ownedBy(tid int) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.owner == tid
}

func (f *fakeWindows) blockInput(on bool) bool {
	if on {
		defer f.waitFor(&f.hangBlock) // after the unlock below
	} else {
		defer f.waitFor(&f.hangFree)
	}
	tid := syscall.Gettid()
	if !on && f.ownedBy(tid) {
		f.waitFor(&f.hangLift)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.threads[tid] = true
	blocked := f.blockedLocked()
	if !on {
		f.releases = append(f.releases, len(f.arrived))
	}
	if on {
		if blocked || f.refuse || f.attachedTo(tid) != f.desktop {
			return false
		}
		if f.refusals > 0 && f.desktop == "Default" {
			f.refusals--
			return false
		}
		f.owner = tid
		return true
	}
	if f.owner != tid || f.deaf {
		return false
	}
	f.owner = 0
	return true
}

func (f *fakeWindows) sendInput(what string) {
	f.waitFor(&f.hang)
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	tid := syscall.Gettid()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.threads[tid] = true
	kind, key, _ := strings.Cut(what, " ")
	delete(f.unfreed, key)
	if f.blockedLocked() && f.owner != tid {
		f.lost = append(f.lost, what)
		if kind == "key_up" {
			f.unfreed[key] = true
		}
		return // lost without an error
	}
	if f.attachedTo(tid) != f.desktop {
		return // the same
	}
	f.arrived = append(f.arrived, what)
}

func (f *fakeWindows) setCursorPos(what string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.arrived = append(f.arrived, what)
}

// localInputWorks reports whether the person at the device can type.
func (f *fakeWindows) localInputWorks() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.blockedLocked()
}

func (f *fakeWindows) switchDesktop(name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.desktop = name
}

// ctrlAltDelAtDevice drops the block and shows the security screen.
func (f *fakeWindows) ctrlAltDelAtDevice() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.owner, f.desktop = 0, "Winlogon"
}

func (f *fakeWindows) ctrlAltDelBySoftware() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.blockedLocked() {
		f.badSAS++
	}
	f.desktop = "Winlogon"
}

func (f *fakeWindows) got(what string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Contains(f.arrived, what)
}

func (f *fakeWindows) discarded(what string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Contains(f.lost, what)
}

func (f *fakeWindows) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

type fakeInputOS struct {
	f        *fakeWindows
	mainOnce *atomic.Bool // reports the main thread once, if set
}

func (o *fakeInputOS) OnMainThread() bool {
	return syscall.Gettid() == os.Getpid() || o.mainOnce != nil && o.mainOnce.CompareAndSwap(true, false)
}
func (o *fakeInputOS) SyncDesktop(bool) {
	o.f.waitFor(&o.f.hangSync)
	o.f.set(func() {
		o.f.attached[syscall.Gettid()] = o.f.desktop
		o.f.opened[syscall.Gettid()] = true
	})
}
func (o *fakeInputOS) Close() {
	o.f.set(func() {
		if tid := syscall.Gettid(); o.f.owner != tid {
			delete(o.f.opened, tid)
		}
	})
}
func (o *fakeInputOS) NormalDesktop() (normal, known bool) {
	o.f.mu.Lock()
	defer o.f.mu.Unlock()
	return o.f.desktop == "Default", o.f.desktop != ""
}
func (o *fakeInputOS) BlockInput(on bool) bool { return o.f.blockInput(on) }

// fakeInjector stands for WindowsInputHandler.
type fakeInjector struct {
	stubInputHandler
	f *fakeWindows
}

func (h *fakeInjector) HandleEvent(ev InputEvent) error {
	if ev.Type == "mouse_move" {
		h.f.setCursorPos(fmt.Sprintf("move %d", ev.X))
		return nil
	}
	h.f.sendInput(ev.Type + " " + ev.Key + ev.Button)
	return nil
}
func (h *fakeInjector) SendKeyPress(key string, _ []string) error {
	h.f.sendInput("press " + key)
	return nil
}
func (h *fakeInjector) TypeText(text string) error { h.f.sendInput("text " + text); return nil }
func (h *fakeInjector) ResetModifierState() error  { h.f.sendInput("reset"); return nil }
func (h *fakeInjector) RefreshScreenGeometry()     {}

// The model runs at a small fraction of the real intervals.
var testInputTiming = inputThreadTiming{
	answer: 100 * time.Millisecond,
	settle: 200 * time.Millisecond,
	inject: 250 * time.Millisecond,
	check:  5 * time.Millisecond,
	sas:    60 * time.Millisecond,
	sasMax: 5 * time.Second,
}

type inputLab struct {
	t      *testing.T
	win    *fakeWindows
	thread *inputThread
	mgr    *InputBlockManager
}

func newInputLab(t *testing.T, timing inputThreadTiming) *inputLab {
	t.Helper()
	win := newFakeWindows()
	thread := newInputThread(func() inputThreadOS { return &fakeInputOS{f: win} })
	thread.timing = timing
	mgr := newInputBlockManager(inputThreadBlockBackend{thread})
	mgr.retryFirst, mgr.retryMax = 10*time.Millisecond, 50*time.Millisecond
	inputBlockMgrInstance = mgr
	inputBlockMgrOnce.Do(func() {})
	t.Cleanup(func() {
		win.set(func() { win.deaf, win.foreign = false, false })
		_ = thread.Unblock()
		thread.mu.Lock()
		if thread.cur != nil {
			thread.lingering++
			close(thread.cur.quit)
		}
		thread.mu.Unlock()
		inputBlockMgrInstance = nil
		inputBlockMgrOnce = sync.Once{}
	})
	return &inputLab{t: t, win: win, thread: thread, mgr: mgr}
}

// labSession is a session with the input path of Windows.
type labSession struct {
	*Session
	mu     sync.Mutex
	status []map[string]any
}

func (l *inputLab) session(id string) *labSession {
	s, _ := liveSession(l.t, id)
	s.inputHandler = NewSafeInput(&threadInputHandler{thread: l.thread, inner: &fakeInjector{f: l.win}}, id)
	ls := &labSession{Session: s}
	s.inputBlockStatusSent = func(body map[string]any) {
		ls.mu.Lock()
		defer ls.mu.Unlock()
		ls.status = append(ls.status, body)
	}
	s.sasHandler = func() error { l.win.ctrlAltDelBySoftware(); return nil }
	return ls
}

func (s *labSession) block(on bool) { s.handleControlMessage([]byte(blockMsg(on))) }

func blockMsg(on bool) string {
	if on {
		return blockInputMsg
	}
	return `{"type":"block_local_input","value":0}`
}

func (s *labSession) key(name string) {
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_down", Key: name})
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_up", Key: name})
}

// last is what the viewer shows.
func (s *labSession) last() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.status) == 0 {
		return nil
	}
	return s.status[len(s.status)-1]
}

func (s *labSession) shows(blocked bool) func() bool {
	return func() bool { st := s.last(); return st != nil && st["blocked"] == blocked }
}

func (l *inputLab) eventually(what string, cond func() bool) {
	l.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if cond() {
			return
		}
	}
	l.t.Fatalf("never: %s", what)
}

func (l *inputLab) want(what string, got, want bool) {
	l.t.Helper()
	if got != want {
		l.t.Fatalf("%s = %v, want %v", what, got, want)
	}
}

func (l *inputLab) hangInjection() (release func()) { return l.hangAt(&l.win.hang) }

func (l *inputLab) hangAt(p *atomic.Pointer[chan struct{}]) (release func()) {
	ch := make(chan struct{})
	p.Store(&ch)
	release = sync.OnceFunc(func() {
		p.CompareAndSwap(&ch, nil)
		close(ch)
	})
	l.t.Cleanup(release)
	return release
}

func (l *inputLab) blocked() bool { return !l.win.localInputWorks() }

func TestRemoteInputArrivesWhileLocalInputIsBlocked(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.want("local input works", l.win.localInputWorks(), false)
	l.want("viewer shows the block", s.shows(true)(), true)

	s.key("k")
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "mouse_click", Button: "left"})
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "mouse_scroll", Delta: 1})
	s.handleTypeText([]byte(`{"type":"type_text","text":"paste\n"}`))
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "mouse_move", X: 7})
	s.safeInput().sync()
	for _, want := range []string{"key_down k", "key_up k", "mouse_click left", "mouse_scroll ", "text paste", "press return", "move 7"} {
		l.want("arrived: "+want, l.win.got(want), true)
	}

	s.block(false)
	l.want("local input works", l.win.localInputWorks(), true)
	l.want("viewer shows the release", s.shows(false)(), true)
}

func TestAllSessionsAndTheBlockShareOneThread(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	a, b := l.session("a"), l.session("b")
	a.block(true)
	var wg sync.WaitGroup
	for _, s := range []*labSession{a, b} {
		wg.Go(func() {
			for range 20 {
				s.key(s.id)
			}
		})
	}
	wg.Wait()
	_ = InjectText(&threadInputHandler{thread: l.thread, inner: &fakeInjector{f: l.win}}, "one shot")
	l.want("input of the other session arrived", l.win.got("key_down b"), true)
	l.want("one-shot text arrived", l.win.got("text one shot"), true)
	a.block(false)
	l.win.mu.Lock()
	defer l.win.mu.Unlock()
	if len(l.win.threads) != 1 {
		t.Errorf("input calls came from %d threads, want 1", len(l.win.threads))
	}
}

func TestBlockLastsUntilTheLastSessionEnds(t *testing.T) {
	for _, first := range []int{0, 1} {
		t.Run(fmt.Sprint("ends first: ", first), func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			s := []*labSession{l.session("a"), l.session("b")}
			s[0].block(true)
			s[1].block(true)
			s[first].Stop()
			l.want("local input works", l.win.localInputWorks(), false)
			s[1-first].key("k")
			l.want("remote key arrived", l.win.got("key_down k"), true)
			s[1-first].Stop()
			l.want("local input works", l.win.localInputWorks(), true)
		})
	}
}

func TestSwitchOffReportsTheBlockOfAnotherSession(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	a, b := l.session("a"), l.session("b")
	a.block(true)
	b.block(true)
	a.block(false)
	l.want("viewer a shows the block", a.shows(true)(), true)
	if a.last()["ok"] != false || a.last()["error"] != errBlockHeldByOther.Error() {
		t.Errorf("answer = %v, want the reason", a.last())
	}
	b.Stop()
	l.eventually("viewer a shows the release", a.shows(false))
}

func TestReleaseWorksFromEveryCaller(t *testing.T) {
	for name, release := range map[string]func(s *labSession){
		"control channel": func(s *labSession) { s.block(false) },
		"cleanup":         func(s *labSession) { s.Stop() },
		"both": func(s *labSession) {
			var wg sync.WaitGroup
			wg.Go(func() { s.block(false) })
			wg.Go(s.Stop)
			wg.Wait()
		},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			for i := range 20 {
				s := l.session(fmt.Sprint(i))
				s.block(true)
				l.want("local input works", l.win.localInputWorks(), false)
				release(s)
				l.want("local input works", l.win.localInputWorks(), true)
				wantInputBlock(t, false, 0)
			}
		})
	}
}

func TestReleaseGoesAheadOfQueuedInput(t *testing.T) {
	timing := testInputTiming
	timing.answer, timing.inject, timing.check = 5*time.Second, 20*time.Second, time.Hour
	for range 8 { // a random order would pass one round in two
		l := newInputLab(t, timing)
		s := l.session("a")
		s.block(true)
		letGo := l.hangInjection()
		h := &threadInputHandler{thread: l.thread, inner: &fakeInjector{f: l.win}}
		var wg sync.WaitGroup
		for range 60 {
			wg.Go(func() { _ = h.HandleEvent(InputEvent{Type: "key_down", Key: "q"}) })
		}
		l.eventually("the first injection runs", func() bool { return l.win.inHang.Load() == 1 })
		wg.Go(func() { s.block(false) })
		time.Sleep(50 * time.Millisecond) // the release and the others queue up
		letGo()
		wg.Wait()
		if n := l.win.releases[0]; n != 1 {
			t.Errorf("%d of 60 injections ran before the release, want the one that was running", n)
		}
		if n := len(l.win.arrived); n != 60 {
			t.Errorf("%d injections arrived, want 60", n)
		}
		l.want("local input works", l.win.localInputWorks(), true)
	}
}

func TestLongTextLetsTheReleaseIn(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	h := &threadInputHandler{thread: l.thread, inner: &fakeInjector{f: l.win}}
	if err := h.TypeText(strings.Repeat("x", 3*threadPieceUnits)); err != nil {
		t.Fatal(err)
	}
	if n := len(l.win.arrived); n != 3 {
		t.Errorf("text went to the thread in %d pieces, want 3", n)
	}
}

func TestReleaseIsConfirmed(t *testing.T) {
	t.Run("nothing was blocked", func(t *testing.T) {
		timing := testInputTiming
		timing.check = time.Hour
		l := newInputLab(t, timing)
		s := l.session("a")
		s.block(true)
		l.win.set(func() { l.win.owner = 0 })
		s.block(false)
		l.want("ok", s.last()["ok"].(bool), true)
		l.want("local input works", l.win.localInputWorks(), true)
	})
	t.Run("the thread cannot lift it", func(t *testing.T) {
		l := newInputLab(t, testInputTiming)
		s := l.session("a")
		s.block(true)
		l.win.set(func() { l.win.deaf = true })
		before := l.thread.current()
		_ = l.mgr.releaseFor(s.Session)
		// Its end lifts the block.
		l.eventually("the given-up thread ends", func() bool {
			select {
			case <-before.exited:
				return true
			default:
				return false
			}
		})
		l.win.set(func() { l.win.deaf = false })
		l.eventually("confirmed", func() bool { return !l.mgr.IsEngaged() })
		l.want("local input works", l.win.localInputWorks(), true)
		s.key("after")
		l.want("the new thread injects", l.win.got("key_down after"), true)
	})
	t.Run("something else blocks", func(t *testing.T) {
		l := newInputLab(t, testInputTiming)
		s := l.session("a")
		s.block(true)
		l.win.set(func() { l.win.owner, l.win.foreign = 0, true })
		s.block(false)
		l.want("ok", s.last()["ok"].(bool), false)
		l.want("viewer shows the block", s.shows(true)(), true)
		l.want("engaged", l.mgr.IsEngaged(), true)
		l.win.set(func() { l.win.foreign = false })
		l.eventually("the viewer is told of the release", s.shows(false))
		l.want("local input works", l.win.localInputWorks(), true)
	})
}

func TestThreadHangsAndComesBack(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s, other := l.session("a"), l.session("b")
	s.block(true)
	letGo := l.hangInjection()
	go s.key("stuck")
	l.eventually("the injection hangs", func() bool { return l.win.inHang.Load() == 1 })
	other.block(false)
	s.block(false)
	l.want("viewer shows the block", s.shows(true)(), true)
	l.want("ok", s.last()["ok"].(bool), false)
	l.want("engaged", l.mgr.IsEngaged(), true)
	letGo()
	l.eventually("the viewer is told of the release", s.shows(false))
	l.want("engaged", l.mgr.IsEngaged(), false)
	l.want("local input works", l.win.localInputWorks(), true)
	other.key("k")
	l.want("the new thread injects", l.win.got("key_down k"), true)
}

func TestThreadHangsForGood(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s, other := l.session("a"), l.session("b")
	s.block(true)
	l.hangInjection()
	go s.key("stuck")
	l.eventually("the injection hangs", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hang.Store(nil) // only this one hangs
	s.Stop()
	time.Sleep(200 * time.Millisecond)
	l.want("still tried", l.mgr.IsEngaged(), true)
	wantInputBlock(t, true, 0)

	// Pointer moves work, and a new Engage keeps the block.
	_ = other.inputHandler.HandleEvent(InputEvent{Type: "mouse_move", X: 3})
	other.safeInput().sync()
	l.want("move arrived", l.win.got("move 3"), true)
	other.block(true)
	wantInputBlock(t, true, 1)
	l.want("viewer shows the block", other.shows(true)(), true)
	other.block(false)
	l.want("ok", other.last()["ok"].(bool), false)
	// The thread ends at last.
	l.win.set(func() { l.win.owner = 0 })
	l.eventually("released", func() bool { return !l.mgr.IsEngaged() })
}

// waitEnded waits until a given-up thread has ended.
func (l *inputLab) waitEnded(w *inputWorker) {
	l.t.Helper()
	waitClosed(l.t, "the given-up thread to end", w.exited)
}

// hangKeyDown starts a press of Shift that hangs, alone, in SendInput.
func (l *inputLab) hangKeyDown(s *labSession) (letGo func(), result chan error) {
	l.t.Helper()
	return l.hangEvent(s, InputEvent{Type: "key_down", Key: "shift"})
}

func (l *inputLab) hangEvent(s *labSession, ev InputEvent) (letGo func(), result chan error) {
	l.t.Helper()
	letGo = l.hangInjection()
	result = make(chan error, 1)
	go func() { result <- s.inputHandler.HandleEvent(ev) }()
	l.eventually("the injection hangs", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hang.Store(nil)
	return letGo, result
}

// Another session that waits gives the thread up. The session of the hanging
// press waits for it, so its release arrives after the press.
func TestReleaseArrivesAfterThePressThatHangs(t *testing.T) {
	for name, release := range map[string]func(*labSession){
		"key up": func(s *labSession) {
			_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_up", Key: "shift"})
		},
		"reset":          func(s *labSession) { s.safeInput().ReleaseAll("test") },
		"session end":    func(s *labSession) { s.Stop() },
		"block released": func(s *labSession) { s.block(false); s.safeInput().ReleaseAll("test") },
	} {
		t.Run(name, func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			s, other := l.session("a"), l.session("b")
			s.safeInput().closeTimeout = 20 * time.Millisecond
			if name == "block released" {
				s.block(true)
			}
			before := l.thread.current()
			letGo, pressed := l.hangKeyDown(s)
			other.key("k")
			l.want("thread replaced", l.thread.current() != before, true)

			released := make(chan struct{})
			go func() { defer close(released); release(s) }()
			time.Sleep(100 * time.Millisecond)
			l.want("released before the press", l.win.got("key_up shift"), false)
			letGo()
			if err := <-pressed; err != nil {
				t.Errorf("key_down = %v", err)
			}
			waitClosed(t, "the release", released)
			l.eventually("released", func() bool { return l.win.got("key_up shift") })
			l.waitEnded(before)
			l.win.set(func() {
				down := slices.Index(l.win.arrived, "key_down shift")
				up := slices.Index(l.win.arrived, "key_up shift")
				if down < 0 || up < down || slices.Contains(l.win.arrived[up:], "key_down shift") {
					t.Errorf("arrived %v, want the press and then its release", l.win.arrived)
				}
			})
		})
	}
}

// The release hangs, and another thread holds the block when it comes back.
func TestReleaseThatHangsIsSentOnceMore(t *testing.T) {
	for _, ev := range []InputEvent{
		{Type: "key_up", Key: "shift"},
		{Type: "key_press", Key: "c", Modifiers: []string{"shift", "Meta"}},
		{Type: "mouse_up", Button: "right"},
	} {
		t.Run(ev.Type, func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			s, other := l.session("a"), l.session("b")
			before := l.thread.current()
			letGo := l.hangInjection()
			done := make(chan struct{})
			go func() { defer close(done); _ = s.inputHandler.HandleEvent(ev) }()
			l.eventually("the injection hangs", func() bool { return l.win.inHang.Load() == 1 })
			l.win.hang.Store(nil)
			other.block(true)
			l.want("blocked by the new thread", l.blocked() && l.thread.current() != before, true)
			letGo()
			waitClosed(t, "the release", done)
			want := []string{"key_up shift"}
			switch ev.Type {
			case "key_press":
				want = []string{"key_up c", "key_up shift", "key_up ctrl"}
			case "mouse_up":
				want = []string{"mouse_up right"}
			}
			l.win.set(func() {
				if !slices.Equal(l.win.arrived, want) {
					t.Errorf("arrived %v, want %v", l.win.arrived, want)
				}
			})
		})
	}
}

// slowTyper takes a while for each piece of text.
type slowTyper struct {
	fakeInjector
	perPiece time.Duration
}

func (h *slowTyper) TypeText(text string) error {
	time.Sleep(h.perPiece)
	return h.fakeInjector.TypeText(text)
}

// A session waits for its own injection, however long it takes.
func TestSlowInputOfOneSessionRunsToItsEnd(t *testing.T) {
	timing := testInputTiming
	timing.inject = 20 * time.Millisecond
	l := newInputLab(t, timing)
	before := l.thread.current()
	s := NewSafeInput(&threadInputHandler{thread: l.thread, inner: &slowTyper{fakeInjector{f: l.win}, 100 * time.Millisecond}}, "slow")
	defer s.Close()
	if err := s.InjectText(strings.Repeat("x", 5*threadPieceUnits), make(chan struct{})); err != nil {
		t.Errorf("paste = %v", err)
	}
	l.want("thread replaced", l.thread.current() != before, false)
	l.win.set(func() {
		if n := len(l.win.arrived); n != 5 {
			t.Errorf("%d pieces arrived, want 5", n)
		}
	})
}

// One hanging call does not hold up the input of the other sessions for good.
func TestHangingInjectionIsGivenUp(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s, other := l.session("a"), l.session("b")
	s.block(true)
	letGo, pressed := l.hangKeyDown(s)
	done := make(chan struct{})
	go func() { defer close(done); other.key("k") }()
	waitClosed(t, "the other session's input", done)
	l.want("engaged", l.mgr.IsEngaged(), true)
	letGo()
	if err := <-pressed; err != nil {
		t.Errorf("hanging injection returned %v", err)
	}
	held := -1
	_ = s.safeInput().submit(false, 0, func() error { held = s.safeInput().held.count(); return nil })
	if held != 1 {
		t.Errorf("%d keys held, want the one that was pressed", held)
	}
}

func TestHangingThreadsAreBounded(t *testing.T) {
	timing := testInputTiming
	timing.inject = 5 * time.Millisecond
	timing.settle = time.Millisecond
	l := newInputLab(t, timing)
	var wg sync.WaitGroup
	t.Cleanup(wg.Wait) // after the hanging calls were let go
	l.hangInjection()
	h := &threadInputHandler{thread: l.thread, inner: &fakeInjector{f: l.win}}
	for range maxLingeringInputThreads + 4 {
		wg.Go(func() { _ = h.HandleEvent(InputEvent{Type: "key_down", Key: "q"}) })
	}
	l.eventually("the bound is reached", func() bool { return l.win.inHang.Load() == maxLingeringInputThreads+1 })
	time.Sleep(100 * time.Millisecond)
	if n := l.win.inHang.Load(); n != maxLingeringInputThreads+1 {
		t.Errorf("%d hanging threads, want %d", n, maxLingeringInputThreads+1)
	}
}

func TestBlockIsSetAgainOnTheNormalDesktop(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.win.set(func() { l.win.owner = 0 })
	l.eventually("blocked again", l.blocked)
	s.key("k")
	l.want("remote key arrived", l.win.got("key_down k"), true)
}

func TestBlockFollowsTheNormalDesktop(t *testing.T) {
	for name, leave := range map[string]func(*fakeWindows){
		"Ctrl+Alt+Del at the device": (*fakeWindows).ctrlAltDelAtDevice,
		"UAC prompt":                 func(f *fakeWindows) { f.switchDesktop("Winlogon") },
	} {
		t.Run(name, func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			s := l.session("a")
			s.block(true)
			leave(l.win)
			l.eventually("lifted on the other desktop", l.win.localInputWorks)
			time.Sleep(20 * testInputTiming.check)
			l.want("local input works", l.win.localInputWorks(), true)
			s.key("there")
			l.want("remote key arrived there", l.win.got("key_down there"), true)
			l.want("viewer shows the block", s.shows(true)(), true)
			l.win.switchDesktop("Default")
			l.eventually("blocked again", l.blocked)
			s.key("back")
			l.want("remote key arrived", l.win.got("key_down back"), true)
			s.Stop()
			l.want("local input works", l.win.localInputWorks(), true)
		})
	}
}

func TestBlockSwitchedOnAwayFromTheNormalDesktopWaitsForIt(t *testing.T) {
	timing := testInputTiming
	timing.check = 100 * time.Millisecond
	l := newInputLab(t, timing)
	s := l.session("a")
	l.win.switchDesktop("Winlogon")
	s.block(true)
	l.want("local input works", l.win.localInputWorks(), true)
	l.win.switchDesktop("Default")
	l.eventually("blocked", l.blocked)
}

func TestReleaseOnTheSecurityScreenEndsTheBlock(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.win.ctrlAltDelAtDevice()
	s.block(false)
	l.win.switchDesktop("Default")
	time.Sleep(20 * testInputTiming.check)
	l.want("local input works", l.win.localInputWorks(), true)
}

func TestCtrlAltDelFromTheViewerPausesTheBlock(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	if l.win.badSAS != 0 {
		t.Fatal("Ctrl+Alt+Del was sent before the release")
	}
	time.Sleep(3 * testInputTiming.sas)
	l.want("local input works", l.win.localInputWorks(), true)
	l.win.switchDesktop("Default")
	l.eventually("blocked again", l.blocked)
}

func TestCtrlAltDelWithoutADesktopChangeKeepsThePause(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	var sent time.Time
	s.sasHandler = func() error {
		time.Sleep(2 * testInputTiming.sas) // a slow send does not use up the pause
		l.want("local input works", l.win.localInputWorks(), true)
		sent = time.Now()
		return nil
	}
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	l.eventually("blocked again", l.blocked)
	if paused := time.Since(sent); paused < testInputTiming.sas {
		t.Errorf("blocked again after %v, want at least %v", paused, testInputTiming.sas)
	}
}

func TestDesktopChangeEndsThePauseEarly(t *testing.T) {
	timing := testInputTiming
	timing.sas = time.Hour
	l := newInputLab(t, timing)
	s := l.session("a")
	s.block(true)
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	time.Sleep(20 * timing.check) // the security screen is seen
	l.win.switchDesktop("Default")
	l.eventually("blocked again", l.blocked)
}

func TestPauseHoldsWhenItMeetsACheck(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	letGo := l.hangAt(&l.win.hangBlock)
	l.eventually("a check runs", func() bool { return l.win.inHang.Load() == 1 })
	s.sasHandler = func() error {
		for end := time.Now().Add(20 * testInputTiming.check); time.Now().Before(end); time.Sleep(time.Millisecond) {
			if !l.win.localInputWorks() {
				t.Fatal("blocked while Ctrl+Alt+Del is sent")
			}
		}
		return nil
	}
	time.AfterFunc(20*time.Millisecond, letGo)
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	l.eventually("blocked again", l.blocked)
}

func TestInputHeldUpByTheDesktopSwitchRunsOnce(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s, other := l.session("a"), l.session("b")
	letGo := l.hangAt(&l.win.hangSync)
	done := make(chan error, 1)
	go func() { done <- s.inputHandler.HandleEvent(InputEvent{Type: "key_down", Key: "shift"}) }()
	l.eventually("the switch hangs", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hangSync.Store(nil) // only this one hangs
	other.key("k")            // waits, so the thread is given up
	if err := <-done; err != nil {
		t.Errorf("key_down = %v", err)
	}
	letGo()
	l.eventually("the given-up thread ends", func() bool {
		l.thread.mu.Lock()
		defer l.thread.mu.Unlock()
		return l.thread.lingering == 0
	})
	l.win.set(func() {
		n := 0
		for _, what := range l.win.arrived {
			if what == "key_down shift" {
				n++
			}
		}
		if n != 1 {
			t.Errorf("arrived %v, want one key_down shift", l.win.arrived)
		}
	})
}

// A block that was answered with an error does not come into effect later, also
// when no further thread can be started.
func TestLateBlockDoesNotCount(t *testing.T) {
	for name, at := range map[string]func(*fakeWindows) *atomic.Pointer[chan struct{}]{
		"desktop switch": func(f *fakeWindows) *atomic.Pointer[chan struct{}] { return &f.hangSync },
		"BlockInput":     func(f *fakeWindows) *atomic.Pointer[chan struct{}] { return &f.hangBlock },
	} {
		t.Run(name, func(t *testing.T) {
			l := newInputLab(t, testInputTiming)
			l.thread.lingering = maxLingeringInputThreads
			s := l.session("a")
			letGo := l.hangAt(at(l.win))
			s.block(true)
			l.want("ok", s.last()["ok"].(bool), false)
			letGo()
			l.eventually("the block is confirmed as off", func() bool { return !l.mgr.IsEngaged() })
			time.Sleep(20 * testInputTiming.check)
			l.want("wanted by the thread", l.thread.On(), false)
			l.want("local input works", l.win.localInputWorks(), true)
		})
	}
}

func TestOneReleaseGivesUpFewThreads(t *testing.T) {
	timing := testInputTiming
	timing.check = time.Hour
	l := newInputLab(t, timing)
	if err := l.thread.Block(); err != nil {
		t.Fatal(err)
	}
	l.win.set(func() { l.win.deaf = true })
	if err := l.thread.Unblock(); err == nil {
		t.Error("an unconfirmed release was reported as done")
	}
	l.win.set(func() {
		if n := len(l.win.threads); n > maxReplacements+1 {
			t.Errorf("%d threads used, want at most %d", n, maxReplacements+1)
		}
	})
}

func TestUnreadableDesktop(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	l.win.switchDesktop("")
	s.block(true)
	l.want("ok", s.last()["ok"].(bool), false)
	l.want("viewer shows the block", s.shows(true)(), false)
	l.win.switchDesktop("Default")
	s.block(true)
	l.want("viewer shows the block", s.shows(true)(), true)
	l.win.switchDesktop("")
	l.eventually("lifted", l.win.localInputWorks)
	l.win.switchDesktop("Default")
	l.eventually("blocked again", l.blocked)
}

func TestCtrlAltDelNeedsAConfirmedRelease(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.win.set(func() { l.win.owner, l.win.foreign = 0, true })
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	if l.win.badSAS != 0 || l.win.desktop != "Default" {
		t.Error("Ctrl+Alt+Del was sent without a confirmed release")
	}
}

func TestBlockThatCannotBeSetAgainIsReported(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	a, b := l.session("a"), l.session("b")
	a.block(true)
	b.block(true)
	l.win.switchDesktop("Winlogon")
	l.eventually("lifted", l.win.localInputWorks)
	l.win.set(func() { l.win.refuse, l.win.desktop = true, "Default" })
	for _, s := range []*labSession{a, b} {
		l.eventually("the viewer shows the end", s.shows(false))
		if s.last()["error"] != errBlockLost.Error() {
			t.Errorf("status = %v, want the reason", s.last())
		}
	}
	wantInputBlock(t, false, 0)
	l.win.set(func() { l.win.refuse = false })
	a.block(true)
	b.block(false) // gives back nothing: its claim ended before
	wantInputBlock(t, true, 1)
	l.want("local input works", l.win.localInputWorks(), false)
}

func TestTimeLimitEndsTheBlockAndTellsTheViewer(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	l.mgr.maxDuration = 40 * time.Millisecond
	s := l.session("a")
	s.block(true)
	l.eventually("the viewer shows the end", s.shows(false))
	if s.last()["error"] != errBlockMaxDuration.Error() {
		t.Errorf("status = %v, want the reason", s.last())
	}
	l.want("local input works", l.win.localInputWorks(), true)
	l.want("session holds the block", s.localInputBlocked.Load(), false)
}

func TestRefusedBlockIsReported(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	l.win.set(func() { l.win.refuse = true })
	s.block(true)
	if st := s.last(); st["ok"] != false || st["blocked"] != false {
		t.Errorf("answer = %v", st)
	}
	wantInputBlock(t, false, 0)
}

func TestWorkerNeverKeepsTheMainThread(t *testing.T) {
	win := newFakeWindows()
	var onMain atomic.Bool
	onMain.Store(true)
	var mainTID, workTID atomic.Int64
	thread := newInputThread(func() inputThreadOS {
		mainTID.CompareAndSwap(0, int64(syscall.Gettid()))
		return &fakeInputOS{f: win, mainOnce: &onMain}
	})
	thread.timing = testInputTiming
	if err := thread.inject(func() error { workTID.Store(int64(syscall.Gettid())); return nil }); err != nil {
		t.Fatal(err)
	}
	if mainTID.Load() == workTID.Load() {
		t.Error("the worker runs on the thread that was reported as the main one")
	}
	w := thread.current()
	thread.retire(w, errReleaseUnconfirmed)
	waitClosed(t, "the worker to end", w.exited)
	for deadline := time.Now().Add(5 * time.Second); threadAlive(int(workTID.Load())); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the worker's OS thread did not end")
		}
	}
}

// Ctrl+Alt+Del at the device, and something else before the next check.
func TestRequestRightAfterCtrlAltDelAtTheDevice(t *testing.T) {
	for name, act := range map[string]func(*inputLab, *labSession){
		"switch off": func(l *inputLab, s *labSession) {
			s.block(false)
			l.want("ok", s.last()["ok"].(bool), true)
			l.want("viewer shows the release", s.shows(false)(), true)
			l.want("engaged", l.mgr.IsEngaged(), false)
		},
		"session end": func(l *inputLab, s *labSession) {
			s.Stop()
			wantInputBlock(l.t, false, 0)
		},
		"viewer ctrl+alt+del": func(l *inputLab, s *labSession) {
			sent := false
			s.sasHandler = func() error { sent = true; return nil }
			s.handleControlMessage([]byte(`{"type":"send_sas"}`))
			l.want("Ctrl+Alt+Del sent", sent, true)
		},
	} {
		t.Run(name, func(t *testing.T) {
			timing := testInputTiming
			timing.check = time.Hour
			l := newInputLab(t, timing)
			s := l.session("a")
			s.block(true)
			before := l.thread.current()
			l.win.ctrlAltDelAtDevice()
			act(l, s)
			l.want("local input works", l.win.localInputWorks(), true)
			l.want("thread replaced", l.thread.current() != before, false)
		})
	}
}

func TestSwitchOffDuringACheckIsConfirmedOnlyWhenLifted(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	l.win.switchDesktop("Winlogon")
	s.block(true) // wanted, and not set on this desktop
	letGo := l.hangAt(&l.win.hangBlock)
	l.win.switchDesktop("Default")
	l.eventually("a check sets the block", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hangBlock.Store(nil)
	s.block(false)
	l.want("viewer shows the block", s.shows(true)(), l.blocked())
	letGo()
	l.eventually("the viewer is told of the release", s.shows(false))
	l.want("local input works", l.win.localInputWorks(), true)
}

func TestGivenUpThreadConfirmsNothing(t *testing.T) {
	timing := testInputTiming
	timing.check = time.Hour
	l := newInputLab(t, timing)
	s := l.session("a")
	s.block(true)
	before := l.thread.current()
	letGo := l.hangAt(&l.win.hangFree)
	off := make(chan struct{})
	go func() { defer close(off); s.block(false) }()
	l.eventually("the release hangs", func() bool { return l.win.inHang.Load() == 1 })
	l.win.hangFree.Store(nil)
	waitClosed(t, "the answer", off)
	l.eventually("confirmed by the new thread", func() bool { return !l.mgr.IsEngaged() })
	s.block(true)
	l.want("blocked", l.blocked(), true)
	letGo()
	l.waitEnded(before)
	s.block(false)
	l.want("local input works", l.win.localInputWorks(), true)
}

func TestUnconfirmedLiftOnAnotherDesktopEndsTheThread(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	before := l.thread.current()
	l.win.set(func() { l.win.deaf, l.win.desktop = true, "Winlogon" })
	l.waitEnded(before)
	l.win.set(func() { l.win.deaf = false })
	l.eventually("local input works", l.win.localInputWorks)
	l.want("viewer shows the block", s.shows(true)(), true)
}

func TestLateReportOfALossLeavesANewBlockOn(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.mgr.handleLost(errBlockLost) // of an earlier block
	wantInputBlock(t, true, 1)
	l.want("blocked", l.blocked(), true)
}

func TestBlockIsSetAgainAfterARefusedPause(t *testing.T) {
	timing := testInputTiming
	timing.sas, timing.sasMax = time.Hour, time.Hour
	l := newInputLab(t, timing)
	s := l.session("a")
	s.block(true)
	l.win.set(func() { l.win.owner, l.win.foreign = 0, true })
	s.handleControlMessage([]byte(`{"type":"send_sas"}`))
	l.win.set(func() { l.win.foreign = false })
	l.eventually("blocked again", l.blocked)
}

func TestFewRefusalsDoNotEndTheBlock(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	l.win.switchDesktop("Winlogon")
	l.eventually("lifted", l.win.localInputWorks)
	l.win.set(func() { l.win.refusals, l.win.desktop = 4, "Default" })
	l.eventually("blocked again or given up", func() bool { return l.blocked() || !l.mgr.IsEngaged() })
	l.want("engaged", l.mgr.IsEngaged(), true)
	l.want("viewer shows the block", s.shows(true)(), true)
}

func TestHeldKeysAreReleasedBeforeTheBlockAtTheEnd(t *testing.T) {
	timing := testInputTiming
	timing.check = time.Hour
	l := newInputLab(t, timing)
	s := l.session("a")
	s.block(true)
	_ = s.inputHandler.HandleEvent(InputEvent{Type: "key_down", Key: "shift"})
	s.Stop()
	l.win.set(func() {
		if len(l.win.releases) == 0 || !slices.Contains(l.win.arrived[:l.win.releases[0]], "key_up shift") {
			t.Errorf("arrived %v, releases of the block at %v; want key_up shift before", l.win.arrived, l.win.releases)
		}
	})
}

func TestEndedSessionGetsNoStatus(t *testing.T) {
	l := newInputLab(t, testInputTiming)
	s := l.session("a")
	s.block(true)
	s.Stop()
	s.mu.Lock()
	n := len(s.status)
	s.mu.Unlock()
	s.inputBlockChanged(l.mgr, nil) // was on its way when the session ended
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.status) != n {
		t.Errorf("status %v after the end", s.status[n:])
	}
}

func TestReplacedThreadClosesItsDesktop(t *testing.T) {
	for name, deaf := range map[string]bool{"block lifted first": false, "block not lifted": true} {
		t.Run(name, func(t *testing.T) {
			timing := testInputTiming
			timing.check = time.Hour
			l := newInputLab(t, timing)
			s := l.session("a")
			s.block(true)
			l.win.set(func() { l.win.deaf = deaf })
			w, tid := l.thread.current(), 0
			_ = l.thread.inject(func() error { tid = syscall.Gettid(); return nil })
			l.thread.retire(w, errInputThreadNoAnswer)
			l.waitEnded(w)
			l.win.set(func() { // the new thread opens its own
				if open := l.win.opened[tid]; open != deaf {
					t.Errorf("desktop open = %v, want %v", open, deaf)
				}
			})
		})
	}
}

// After any sequence of events, local input works once no session wants the
// block, and no release was lost to it.
func TestLocalInputWorksAfterAnySequence(t *testing.T) {
	const sequences = 200
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	timing := testInputTiming
	timing.answer, timing.settle, timing.inject = 20*time.Millisecond, 40*time.Millisecond, 60*time.Millisecond
	timing.check, timing.sas = 2*time.Millisecond, 10*time.Millisecond
	for i := range sequences {
		rng := rand.New(rand.NewPCG(seed, uint64(i)))
		var log []string
		ok := t.Run(fmt.Sprint(i), func(t *testing.T) {
			l := newInputLab(t, timing)
			if rng.IntN(4) == 0 {
				l.mgr.maxDuration = time.Duration(1+rng.IntN(20)) * time.Millisecond
			}
			sessions := []*labSession{l.session("a"), l.session("b")}
			letGo := func() {}
			var wg sync.WaitGroup
			for range 5 + rng.IntN(15) {
				s := sessions[rng.IntN(2)]
				name := ""
				switch rng.IntN(12) {
				case 0, 1, 2:
					name = "on"
					s.block(true)
				case 3, 4:
					name = "off"
					s.block(false)
				case 5:
					name = "off and end"
					wg.Go(func() { s.block(false) })
					s.Stop()
				case 6:
					name = "device ctrl+alt+del"
					l.win.ctrlAltDelAtDevice()
				case 7:
					name = "viewer ctrl+alt+del"
					s.handleControlMessage([]byte(`{"type":"send_sas"}`))
				case 8:
					name = "normal desktop"
					l.win.switchDesktop("Default")
				case 9:
					name = "hang"
					letGo()
					letGo = l.hangInjection()
					wg.Go(func() { s.key("h") })
				case 10:
					name = "come back"
					letGo()
				case 11:
					name = "keys"
					wg.Go(func() { s.key("k") })
				}
				log = append(log, s.id+": "+name)
				time.Sleep(time.Duration(rng.IntN(5)) * time.Millisecond)
			}
			letGo()
			l.win.switchDesktop("Default")
			for _, s := range sessions {
				if rng.IntN(2) == 0 {
					s.block(false)
				}
				s.Stop()
			}
			wg.Wait()
			l.eventually("the block is confirmed as off", func() bool { return !l.mgr.IsEngaged() })
			l.eventually("local input works", l.win.localInputWorks)
			time.Sleep(3 * timing.check)
			l.want("local input works", l.win.localInputWorks(), true)
			wantInputBlock(t, false, 0)
			l.eventually("no release stays lost to the block", func() bool {
				l.win.mu.Lock()
				defer l.win.mu.Unlock()
				return len(l.win.unfreed) == 0
			})
			if l.win.badSAS != 0 {
				t.Error("Ctrl+Alt+Del was sent before the release")
			}
		})
		if !ok {
			t.Fatalf("sequence %d of seed %d: %s", i, seed, strings.Join(log, ", "))
		}
	}
}
