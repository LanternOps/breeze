package heartbeat

import (
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/websocket"
)

// outboxModel says what must be on disk: for each id the last result stored,
// unless an answer or a limit ended it.
type outboxModel struct {
	mu sync.Mutex
	// gone holds the generations that were answered or evicted.
	gone map[uint64]string
	// stored is the last generation Put returned for an id, and its content.
	stored map[string]storedForModel
}

type storedForModel struct {
	gen     uint64
	content string
}

// check looks at id between two results of its producer: the last one is on
// disk, whole, unless something ended it.
func (m *outboxModel) check(t *testing.T, o *resultOutbox, id string) {
	t.Helper()
	o.lockDisk() // no write or eviction is half done
	defer o.disk.Unlock()
	_, indexed := o.lookup(id)
	raw, readErr := os.ReadFile(o.entryPath(id))
	m.mu.Lock()
	last := m.stored[id]
	how, gone := m.gone[last.gen] // set before the answer is given
	m.mu.Unlock()
	if gone {
		return
	}
	if !indexed || readErr != nil {
		t.Errorf("%s: result %s (%q) is lost: indexed %v, file %v", id, last.content, how, indexed, readErr)
		return
	}
	if entry, err := decodeOutboxEntry(raw); err != nil || !strings.HasPrefix(entry.Result.Error, last.content) {
		t.Errorf("%s: file holds %q (%v), want result %s", id, entry.Result.Error, err, last.content)
	}
}

func (m *outboxModel) end(gen uint64, how string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.gone[gen] = how
}

// Writers, answers, replays, resends and evictions on a handful of ids, with a
// disk that is slow now and then. A result that was never acknowledged is not
// missing from the disk afterwards, one that was is not there, and the index
// says exactly what the directory does.
func TestConcurrentPutAckReplayEvictLosesNothing(t *testing.T) {
	for name, limits := range map[string]struct {
		pending int
		bytes   int64
	}{
		"no limit reached": {256, 64 << 20},
		"evictions":        {3, 64 << 20},
		"bodies dropped":   {256, 6_000},
	} {
		t.Run(name, func(t *testing.T) {
			o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
			o.maxPending, o.maxBytes = limits.pending, limits.bytes
			o.faultFn = func(string) error { // always called with o.disk held
				if rand.IntN(8) == 0 {
					time.Sleep(time.Duration(rand.IntN(300)) * time.Microsecond)
				}
				return nil
			}
			// Not flushed, for more rounds in the time: this is about the order
			// of steps, not about a power loss.
			o.syncFile = func(*os.File) error { return nil }
			o.syncDir = func(string) error { return nil }
			model := &outboxModel{gone: map[uint64]string{}, stored: map[string]storedForModel{}}
			o.evictFn = func(_ string, gen uint64) { model.end(gen, "evicted") }

			const ids, rounds = 5, 150
			ack := func(id string, gen uint64) {
				if gen > 0 {
					model.end(gen, "acknowledged")
					o.Ack(id, gen)
				}
			}
			var producers, others sync.WaitGroup
			stop := make(chan struct{})
			for n := range ids {
				// One producer per id: which of two results is the later one
				// must be known.
				producers.Go(func() {
					id := testUUID(n)
					for round := range rounds {
						r := testResult(id)
						r.Error = strconv.Itoa(round)
						r.Stdout = strings.Repeat("x", 1_000)
						gen, err := o.put("run_script", r, true)
						if err != nil {
							t.Errorf("put: %v", err)
							return
						}
						model.mu.Lock()
						model.stored[id] = storedForModel{gen, r.Error}
						model.mu.Unlock()
						model.check(t, o, id)
						sent := storedGen(t, o, r)
						if sent != 0 && sent != gen {
							t.Errorf("%s round %d: sent as generation %d, stored as %d", id, round, sent, gen)
						}
						switch rand.IntN(4) {
						case 0:
							ack(id, sent)
						case 1: // the answer comes while the next result is written
							producers.Go(func() {
								time.Sleep(time.Duration(rand.IntN(500)) * time.Microsecond)
								ack(id, sent)
							})
						case 2: // a late failure to send it; it is stored already
							if !o.Enqueue(r) {
								t.Error("Enqueue failed")
							}
							// Evicted in between, it is a new entry.
							model.mu.Lock()
							if meta, ok := o.lookup(id); ok && meta.gen != gen {
								model.stored[id] = storedForModel{meta.gen, r.Error}
							}
							model.mu.Unlock()
						}
						model.check(t, o, id)
					}
				})
			}
			for range 2 {
				others.Go(func() {
					for {
						select {
						case <-stop:
							return
						default:
						}
						o.Replay(func(r websocket.CommandResult) error {
							gen := storedGen(t, o, r)
							if rand.IntN(60) == 0 {
								ack(r.CommandID, gen)
							}
							return nil
						}, nil)
					}
				})
			}
			others.Go(func() {
				for {
					select {
					case <-stop:
						return
					default:
						o.Get(testUUID(rand.IntN(ids)))
						o.enqueue("", testResult(fmt.Sprintf("mon-%d", rand.IntN(3))))
					}
				}
			})

			finished := make(chan struct{})
			go func() { producers.Wait(); close(stop); others.Wait(); close(finished) }()
			select {
			case <-finished:
			case <-time.After(90 * time.Second):
				t.Fatal("deadlock")
			}
			<-o.cleaner.Flushed()

			onDisk := map[string]bool{}
			for _, path := range jsonFilesIn(t, o.dir) {
				onDisk[strings.TrimSuffix(filepath.Base(path), ".json")] = true
			}
			reopened := newResultOutbox(o.dir)
			kept := 0
			for id, last := range model.stored {
				how, gone := model.gone[last.gen]
				if gone != !onDisk[id] {
					t.Errorf("%s: on disk = %v, but it was %q", id, onDisk[id], how)
				}
				if gone {
					continue
				}
				kept++
				got, ok := reopened.Get(id)
				if !ok || strings.TrimSuffix(got.Error, " ("+strippedDetailNote+")") != last.content {
					t.Errorf("%s: the next process reads %+v (%v), want round %s", id, got.Error, ok, last.content)
				}
			}
			entries := o.oldestFirst()
			if len(entries) != len(onDisk) {
				t.Errorf("index has %d entries, the directory %d", len(entries), len(onDisk))
			}
			var total int64
			for _, e := range entries {
				total += e.size
				if !onDisk[e.id] {
					t.Errorf("%s is in the index but not on disk", e.id)
				}
			}
			if total != o.total {
				t.Errorf("total = %d, entries add up to %d", o.total, total)
			}
			if tmps, _ := filepath.Glob(filepath.Join(o.dir, "*.tmp")); len(tmps) != 0 {
				t.Errorf("leftover %v", tmps)
			}
			t.Logf("%d results kept, %d ended", kept, len(model.gone))
		})
	}
}
