//go:build cmdstore_faults

package heartbeat

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// The real command store on a disk with problems. These need the store's fault
// points, so they run only with its build tag (see the CI step for cmdstore).

var errNoSpace = &os.PathError{Op: "write", Path: "disk", Err: syscall.ENOSPC}

func withFault(t *testing.T, hook func(point, path string) error) {
	t.Helper()
	cmdstore.SetFault(hook)
	t.Cleanup(func() { cmdstore.SetFault(nil) })
}

func isAcceptLog(path string) bool { return strings.HasPrefix(filepath.Base(path), "accept-") }

// Command reconcile plan, review focus 2: the disk fills between two commands.
func TestDiskFullAtAcceptance_CleanupStillAcceptedViaReserve(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	session := p.commandJournal.Session()
	deliver := func(session string) (string, websocket.CommandResult) {
		id := uuid.NewString()
		res := p.HandleCommand(websocket.Command{ID: id, Type: deliveryTestType, AgentSession: session, Reconcile: websocket.KnownReconcileOffer(true)})
		p.onWSResultHandedOff(res)
		return id, res
	}
	reserve := filepath.Join(p.root, "commands", "reserve")
	var mu sync.Mutex
	free := 0 // accepted lines that fit once the reserve is gone
	withFault(t, func(point, path string) error {
		mu.Lock()
		defer mu.Unlock()
		if point != "append.write" || !isAcceptLog(path) {
			if point == "file.write" && strings.HasPrefix(filepath.Base(path), "reserve") && free >= 0 {
				return errNoSpace
			}
			return nil
		}
		if _, err := os.Stat(reserve); err == nil {
			return errNoSpace // the reserve holds the last of the space
		}
		if free == 0 {
			return errNoSpace
		}
		if free > 0 {
			free--
		}
		return nil
	})
	fill := func(lines int) { mu.Lock(); defer mu.Unlock(); free = lines }

	fill(3) // room for one command: accepted, finished, acked
	id, res := deliver(session)
	if res.Status != "completed" {
		t.Fatalf("a cleanup command on a full disk was answered %+v", res)
	}
	p.wantRuns(t, id, 1)
	awaitCond(t, "the acknowledgement", func() bool { e, _ := p.store.Lookup(id); return e.State == cmdstore.StateAcked })
	if _, err := os.Stat(reserve); !os.IsNotExist(err) {
		t.Fatalf("the reserve was not given up: %v", err)
	}

	// Now nothing fits. What the server was told a session for is refused.
	fill(0)
	id, res = deliver(session)
	if !strings.HasPrefix(res.Error, "acceptance_not_recorded") {
		t.Fatalf("answered %+v", res)
	}
	p.wantRuns(t, id, 0)
	// From then on the server is told none, and commands run as before.
	if p.commandJournal.Session() != "" {
		t.Fatal("a session is still named")
	}
	id, res = deliver("")
	if res.Status != "completed" {
		t.Fatalf("answered %+v", res)
	}
	p.wantRuns(t, id, 1)

	// Space returns.
	fill(-1)
	p.commandJournal.store.pause = 0
	id, res = deliver("")
	if res.Status != "completed" || p.commandJournal.Session() != session {
		t.Fatalf("answered %+v, session %q", res, p.commandJournal.Session())
	}
	p.wantRuns(t, id, 1)
	p.wantState(t, id, cmdstore.StateFinished)
}

// An fsync that does not return, with the store's real lock held across it.
func TestHangingFsyncOfTheStoreHoldsUpNothingElse(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.setWait(300 * time.Millisecond)
	unanswered := uuid.NewString()
	mustPut(t, p.resultOutbox, testResult(unanswered))
	ws := connectWS(t, p.Heartbeat, api.URL)
	awaitCond(t, "the stored result", func() bool { return len(api.framesFor(unanswered)) == 1 })

	hung, resume := make(chan struct{}, 64), make(chan struct{})
	withFault(t, func(point, path string) error {
		if point == "file.sync" && isAcceptLog(path) {
			hung <- struct{}{}
			<-resume
		}
		return nil
	})
	released := false
	release := func() {
		if !released {
			released = true
			close(resume)
		}
	}
	t.Cleanup(release)

	waiting := uuid.NewString()
	api.write(t, map[string]any{"id": waiting, "type": deliveryTestType})
	<-hung
	api.write(t, map[string]any{"type": "ack", "commandId": unanswered})
	if !probeReadPump(t, api) {
		t.Fatal("no frame is read")
	}
	within(t, 2*time.Second, "the session", func() { p.commandJournal.Session() })
	within(t, polledIntakeWait+2*time.Second, "the heartbeat", func() {
		p.takePolled([]Command{{ID: uuid.NewString(), Type: deliveryTestType}})
	})
	awaitCond(t, "the refusal", func() bool {
		frames := api.framesFor(waiting)
		return len(frames) >= 1 && strings.HasPrefix(frames[0].Error, "acceptance_not_recorded")
	})
	// The agent reconnects by itself to withdraw its session.
	awaitCond(t, "a new connection", func() bool { return api.connections() == 2 })
	if !probeReadPump(t, api) {
		t.Fatal("the new connection reads nothing")
	}
	within(t, 5*time.Second, "the websocket's stop", ws.Stop)
	within(t, 5*time.Second, "letting go of the store", p.commandJournal.CloseStore)
	release()
	awaitCond(t, "the late record to be closed", func() bool {
		e, _ := p.store.Lookup(waiting)
		return e.State != cmdstore.StateAccepted
	})
	p.wantRuns(t, waiting, 0)
}

// hangLog makes every flush of the store's log hang, with the store's lock held,
// until release.
func hangLog(t *testing.T) (hung <-chan struct{}, release func()) {
	t.Helper()
	reached, resume := make(chan struct{}, 64), make(chan struct{})
	withFault(t, func(point, path string) error {
		if point == "file.sync" && isAcceptLog(path) {
			reached <- struct{}{}
			<-resume
		}
		return nil
	})
	release = sync.OnceFunc(func() { close(resume) })
	t.Cleanup(release)
	return reached, release
}

// What the agent asks the store beside intake is answered from memory while the
// disk hangs: the orphan watch, which holds the journal's lock that commands
// need to start, and a refusal as the agent stops.
func TestQuestionsToAHangingStoreAreAnswered(t *testing.T) {
	api := newRestAPI(t, 200)
	p := startIntakeProcess(t, api.URL, t.TempDir(), nil)
	p.commandJournal.store.setWait(200 * time.Millisecond)
	hung, release := hangLog(t)
	first := make(chan struct{})
	go func() {
		defer close(first)
		p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType, AgentSession: p.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)})
	}()
	<-hung
	<-first
	within(t, 5*time.Second, "the orphan watch", func() { p.commandJournal.RecoverOne(uuid.NewString(), p.resultOutbox) })
	id := uuid.NewString()
	within(t, 5*time.Second, "a command", func() { p.takePolled([]Command{{ID: id, Type: deliveryTestType}}); p.drainPool(t) })
	p.wantRuns(t, id, 1)
	p.StopAcceptingCommands()
	within(t, 5*time.Second, "a refusal", func() {
		if res := p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType}); res.Error != shuttingDownError {
			t.Errorf("answered %+v", res)
		}
	})
	release()
}

// Nor does a disk that hangs as the agent starts keep it from starting.
func TestHangingStoreDoesNotHoldUpTheStart(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, resultOutboxDirName)
	for range 3 { // an older release was running these
		newCommandJournal(commandJournalDir(dir)).Begin(Command{ID: uuid.NewString(), Type: deliveryTestType})
	}
	o := outboxOf(dir, intakeAgent)
	h := &Heartbeat{resultOutbox: o, commandJournal: openCommandJournal(o)}
	if h.commandJournal.store == nil {
		t.Fatal("setup")
	}
	h.commandJournal.store.setWait(200 * time.Millisecond)
	_, release := hangLog(t)
	within(t, 5*time.Second, "the start", h.recoverCommands)
	if got := replayedIDs(o); len(got) != 3 {
		t.Fatalf("%d interrupted commands reported, want 3", len(got))
	}
	release()
	awaitCond(t, "the records to be closed", func() bool { return len(h.commandJournal.unfinished()) == 0 })
	h.commandJournal.CloseStore()
}

// Whatever step of the store fails, from its opening on, and for good: the agent
// goes on running commands, each of them once. At most the ones that arrive
// before it has withdrawn its session are refused, and those do not run.
func TestStoreFailingAtAnyStepNeverStopsCommands(t *testing.T) {
	api := newRestAPI(t, 200)

	// The steps there are, from a life without faults.
	var mu sync.Mutex
	var points []string
	withFault(t, func(point, _ string) error {
		mu.Lock()
		defer mu.Unlock()
		if !slices.Contains(points, point) {
			points = append(points, point)
		}
		return nil
	})
	root := t.TempDir()
	for range 2 {
		p := startIntakeProcess(t, api.URL, root, nil)
		for range 3 {
			p.onWSResultHandedOff(p.HandleCommand(websocket.Command{ID: uuid.NewString(), Type: deliveryTestType}))
		}
		p = p.restart(t, api.URL, nil)
		p.commandJournal.CloseStore()
	}
	if len(points) < 10 {
		t.Fatalf("setup: only %v", points)
	}

	// A store that is there already, one line short of its cap: the first command
	// fits, the second makes it rotate, which touches the disk in every way there
	// is but reading.
	seeded := t.TempDir()
	if err := os.MkdirAll(filepath.Join(seeded, resultOutboxDirName), 0700); err != nil {
		t.Fatal(err)
	}
	nearlyFullStore(t, seeded).close()
	atOpenOnly := []string{"dir.secure", "file.read"}
	silent := newRestAPI(t, 403) // no result is acknowledged, or there would be room again

	for _, failing := range points {
		for _, when := range []string{"from the start", "from the start on an existing store", "from the second command on"} {
			if when == "from the second command on" && slices.Contains(atOpenOnly, failing) ||
				when == "from the start" && failing == "file.read" {
				continue
			}
			t.Run(failing+" "+when, func(t *testing.T) {
				fails, hits := when != "from the second command on", 0
				withFault(t, func(point, _ string) error {
					mu.Lock()
					defer mu.Unlock()
					if fails && point == failing {
						hits++
						return errNoSpace
					}
					return nil
				})
				root := t.TempDir()
				if when != "from the start" {
					root = copyDisk(t, seeded)
				}
				h := newDeliveryHeartbeat(t, silent.URL, filepath.Join(root, resultOutboxDirName), nil)
				runs := &executions{}
				countRuns(t, runs)
				h.resultOutbox = outboxOf(h.resultOutbox.dir, intakeAgent)
				h.commandJournal = openCommandJournal(h.resultOutbox)
				defer h.commandJournal.CloseStore()
				h.recoverCommands()

				refused, ran := 0, 0
				for i := range 6 {
					if i == 1 {
						mu.Lock()
						fails = true
						mu.Unlock()
					}
					id := uuid.NewString()
					cmd := websocket.Command{ID: id, Type: deliveryTestType, AgentSession: h.commandJournal.Session(), Reconcile: websocket.KnownReconcileOffer(true)}
					res := h.HandleCommand(cmd)
					h.onWSResultHandedOff(res)
					switch {
					case res.Status == "completed" && runs.of(id) == 1:
						ran++
					case strings.HasPrefix(res.Error, "acceptance_not_recorded") && runs.of(id) == 0:
						refused++
					default:
						t.Fatalf("command %d: %+v, ran %d times", i, res, runs.of(id))
					}
					h.HandleCommand(cmd) // again
					if n := runs.of(id); n > 1 {
						t.Fatalf("command %d ran %d times", i, n)
					}
				}
				if refused > 1 || ran < 5 {
					t.Fatalf("%d refused, %d ran", refused, ran)
				}
				mu.Lock()
				defer mu.Unlock()
				if hits == 0 {
					t.Fatal("the step was never reached, so this proves nothing")
				}
			})
		}
	}
}
