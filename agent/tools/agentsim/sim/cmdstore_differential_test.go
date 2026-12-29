//go:build cmdstore_faults

package sim

import (
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// The store model against the agent's real command store: the same random
// deliveries, results, acknowledgements, reconcile requests and restarts go to
// both, and after each step they must have decided the same, list the same
// commands and have cost the same. A lab run proves nothing about the agent if
// they part.
//
// It counts the real store's flushes at its fault points, so it needs their
// build tag. CI runs it in the cmdstore fault-point step.
func TestModelAgreesWithTheRealStore(t *testing.T) {
	// Flushes, except those of result files, which are not the store's.
	var syncs uint64
	cmdstore.SetFault(func(point, _ string) error {
		if point == "file.sync" || point == "dir.sync" {
			syncs++
		}
		return nil
	})
	t.Cleanup(func() { cmdstore.SetFault(nil) })

	steps := map[string]int{}
	for seed := range uint64(15) {
		d := &differential{t: t, rng: rand.New(rand.NewPCG(seed, 1)), root: t.TempDir(), syncs: &syncs, stored: map[string]bool{}}
		d.start()
		for step := range 300 {
			name := d.step()
			steps[name]++
			d.compare(seed, step, name)
		}
		if err := d.real.Close(); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"run", "re-send", "duplicate", "replay", "ignored", "finish", "ack", "restart",
		string(agentws.ReconcileRunning), string(agentws.ReconcileFinished), string(agentws.ReconcileNeverAccepted), string(agentws.ReconcileIndeterminate)} {
		if steps[name] == 0 {
			t.Errorf("no step was %q, so nothing was compared there", name)
		}
	}
	t.Logf("compared %v", steps)
}

type differential struct {
	t     *testing.T
	rng   *rand.Rand
	root  string
	real  *cmdstore.Store
	model *commandStore

	ids, requests []string
	stored        map[string]bool // ids with a result file
	syncs         *uint64
	resultSyncs   uint64
}

func (d *differential) start() {
	*d.syncs = 0
	d.open()
	d.model = newCommandStore()
	for range 12 {
		d.ids = append(d.ids, newID())
	}
	d.requests = []string{newID(), newID()}
	d.compare(0, -1, "a new store")
}

func (d *differential) open() {
	d.t.Helper()
	store, _, err := cmdstore.Open(d.root, "agent", cmdstore.Options{})
	if err != nil {
		d.t.Fatal(err)
	}
	d.real = store
}

// step does one random thing to both and returns what it was.
func (d *differential) step() string {
	d.t.Helper()
	id := d.ids[d.rng.IntN(len(d.ids))]
	switch op := d.rng.IntN(100); {
	case op < 35:
		return d.deliver(id)
	case op < 60:
		if e, _ := d.real.Lookup(id); e.State != cmdstore.StateAccepted {
			return "nothing"
		}
		d.finish(id)
		d.model.finish(completed(id))
		return "finish"
	case op < 75:
		if !d.stored[id] {
			return "nothing"
		}
		if err := d.real.Acked(id); err != nil {
			d.t.Fatal(err)
		}
		d.model.ack(d.model.session(), id)
		delete(d.stored, id)
		return "ack"
	case op < 95:
		return d.ask(id)
	default:
		d.restart()
		return "restart"
	}
}

func (d *differential) finish(id string) {
	d.t.Helper()
	if _, err := d.real.Finish(id); err != nil {
		d.t.Fatal(err)
	}
	d.stored[id] = true
	d.resultSyncs += fsyncsReplaceFile
}

func (d *differential) deliver(id string) string {
	d.t.Helper()
	cmd := command(id)
	if d.rng.IntN(3) == 0 {
		cmd.RedeliveryOf = d.requests[d.rng.IntN(len(d.requests))]
	}
	decision, _, err := d.real.Intake(cmd.ID, cmd.Type, cmd.RedeliveryOf)
	if err != nil {
		d.t.Fatal(err)
	}
	want := map[cmdstore.IntakeDecision]intakeDecision{
		cmdstore.Run: intakeRun, cmdstore.RunRedelivery: intakeRun, cmdstore.IgnoreDisowned: intakeIgnored,
		cmdstore.DuplicateRunning: intakeDuplicate, cmdstore.DuplicateDone: intakeDuplicate, cmdstore.ReplayResult: intakeReplay,
	}[decision]
	if got := d.model.intake(d.model.session(), cmd); got != want {
		d.t.Fatalf("delivery %+v: the real store says %v, the model %d", cmd, decision, got)
	}
	switch decision {
	case cmdstore.Run:
		return "run"
	case cmdstore.RunRedelivery:
		return "re-send"
	case cmdstore.ReplayResult:
		return "replay"
	case cmdstore.IgnoreDisowned:
		return "ignored"
	}
	return "duplicate"
}

// ask puts one command in a reconcile request. The real store's part of the
// answer is Lookup and Disown.
func (d *differential) ask(id string) string {
	d.t.Helper()
	request := d.requests[d.rng.IntN(len(d.requests))]
	answer, _ := d.model.answer(d.model.session(), ask(request, id))
	want := agentws.ReconcileFinished
	switch entry, known := d.real.Lookup(id); {
	case !known, entry.State == cmdstore.StateDisowned:
		want = agentws.ReconcileIndeterminate
		if identity, err := d.real.Disown(id, request); err == nil && identity.StoreID == d.real.Identity().StoreID {
			want = agentws.ReconcileNeverAccepted
		}
	case entry.Type != script:
		want = agentws.ReconcileIndeterminate
	case entry.State == cmdstore.StateAccepted:
		want = agentws.ReconcileRunning
	}
	if got := answer.Answers[0].State; got != want {
		d.t.Fatalf("asked about %s: the model answers %s, the real store gives %s", id, got, want)
	}
	return string(want)
}

func (d *differential) restart() {
	d.t.Helper()
	before, modelBefore := d.real.Identity(), d.model.hello()
	// A clean stop saves the store's uptime. The model's processes are killed.
	counted := *d.syncs
	if err := d.real.Close(); err != nil {
		d.t.Fatal(err)
	}
	*d.syncs = counted
	d.open()
	interrupted := d.model.restart()

	after, modelAfter := d.real.Identity(), d.model.hello()
	if after.StoreID != before.StoreID || !slices.Equal(after.Lineage[:len(after.Lineage)-1], before.Lineage) {
		d.t.Fatalf("the real store: %+v after %+v", after, before)
	}
	if modelAfter.StoreID != modelBefore.StoreID || !slices.Equal(modelAfter.Lineage[:len(modelAfter.Lineage)-1], modelBefore.Lineage) ||
		len(modelAfter.Lineage) != len(after.Lineage) {
		d.t.Fatalf("the model: %+v after %+v", modelAfter, modelBefore)
	}
	var unfinished []string
	for _, ref := range d.real.Unfinished() {
		unfinished = append(unfinished, ref.ID)
		d.finish(ref.ID)
	}
	slices.Sort(unfinished)
	if !slices.Equal(unfinished, interrupted) {
		d.t.Fatalf("interrupted: %v in the real store, %v in the model", unfinished, interrupted)
	}
}

func (d *differential) compare(seed uint64, step int, did string) {
	d.t.Helper()
	for _, id := range d.ids {
		entry, listed := d.real.Lookup(id)
		c := d.model.commands[id]
		if listed != (c != nil) || listed && (string(entry.State) != string(c.state) || entry.Type != c.typ || entry.DisownedFor != c.disownedFor) {
			d.t.Fatalf("seed %d, step %d (%s), %s: %+v (%v) in the real store, %+v in the model", seed, step, did, id, entry, listed, c)
		}
	}
	// Times and sequence numbers can differ by a digit or two per line.
	real, slack := d.logSize(), int64(40+3*len(d.model.commands))
	if off := real - d.model.logBytes; off > slack || off < -slack {
		d.t.Fatalf("seed %d, step %d (%s): the log has %d bytes, the model %d", seed, step, did, real, d.model.logBytes)
	}
	if runtime.GOOS == "windows" {
		return // has no directory flushes; the model counts those of Unix
	}
	if real := *d.syncs + d.resultSyncs; real != d.model.fsyncs {
		d.t.Fatalf("seed %d, step %d (%s): %d flushes, the model counts %d", seed, step, did, real, d.model.fsyncs)
	}
}

func (d *differential) logSize() int64 {
	d.t.Helper()
	entries, err := os.ReadDir(filepath.Join(d.root, "commands"))
	if err != nil {
		d.t.Fatal(err)
	}
	size := int64(-1)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "accept-") {
			info, err := entry.Info()
			if err != nil || size >= 0 {
				d.t.Fatalf("logs %v (%v), want one", entries, err)
			}
			size = info.Size()
		}
	}
	return size
}
