package cmdstore

import (
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func wantIntake(t *testing.T, s *Store, id, typ, redeliveryOf string, want IntakeDecision) {
	t.Helper()
	got, identity, err := s.Intake(id, typ, redeliveryOf)
	must(t, err)
	if got != want {
		t.Fatalf("Intake(%s, %q, %q) = %v, want %v", id, typ, redeliveryOf, got, want)
	}
	if !sameIdentity(identity, s.Identity()) {
		t.Fatalf("Intake returned the identity %+v, the store has %+v", identity, s.Identity())
	}
}

// One row per line of the decision table (command reconcile spec, §4.2).
func TestIntakeDecisions(t *testing.T) {
	const typ = "run_script"
	request := newID()
	for name, tc := range map[string]struct {
		before              func(t *testing.T, s *Store, id string)
		typ, redeliveryOf   string
		want                IntakeDecision
		after               State // "" when the id must stay unlisted
		thenPlainDuplicates IntakeDecision
	}{
		"unknown id": {
			typ: typ, want: Run, after: StateAccepted, thenPlainDuplicates: DuplicateRunning},
		"accepted": {
			before: func(t *testing.T, s *Store, id string) { accept(t, s, id, typ) },
			typ:    typ, want: DuplicateRunning, after: StateAccepted, thenPlainDuplicates: DuplicateRunning},
		"finished": {
			before: func(t *testing.T, s *Store, id string) { accept(t, s, id, typ); finish(t, s, id) },
			typ:    typ, want: ReplayResult, after: StateFinished, thenPlainDuplicates: ReplayResult},
		"acknowledged": {
			before: func(t *testing.T, s *Store, id string) { accept(t, s, id, typ); must(t, s.Acked(id)) },
			typ:    typ, want: DuplicateDone, after: StateAcked, thenPlainDuplicates: DuplicateDone},
		"known under another type": {
			before: func(t *testing.T, s *Store, id string) { accept(t, s, id, "reboot"); finish(t, s, id) },
			typ:    typ, want: DuplicateDone, after: StateFinished, thenPlainDuplicates: DuplicateDone},
		"finished, recorded without a type": {
			before: func(t *testing.T, s *Store, id string) { finish(t, s, id) },
			typ:    typ, want: ReplayResult, after: StateFinished, thenPlainDuplicates: ReplayResult},
		"disowned, late original": {
			before: func(t *testing.T, s *Store, id string) { disown(t, s, id, request) },
			typ:    typ, want: IgnoreDisowned, after: StateDisowned, thenPlainDuplicates: IgnoreDisowned},
		"disowned, re-send for another request": {
			before: func(t *testing.T, s *Store, id string) { disown(t, s, id, request) },
			typ:    typ, redeliveryOf: newID(), want: IgnoreDisowned, after: StateDisowned, thenPlainDuplicates: IgnoreDisowned},
		"disowned, re-send that names no request id": {
			before: func(t *testing.T, s *Store, id string) { disown(t, s, id, request) },
			typ:    typ, redeliveryOf: "x", want: IgnoreDisowned, after: StateDisowned, thenPlainDuplicates: IgnoreDisowned},
		"disowned, the bound re-send": {
			before: func(t *testing.T, s *Store, id string) { disown(t, s, id, request) },
			typ:    typ, redeliveryOf: request, want: RunRedelivery, after: StateAccepted, thenPlainDuplicates: DuplicateRunning},
		"disowned, the bound re-send in other letter case": {
			before: func(t *testing.T, s *Store, id string) { disown(t, s, id, request) },
			typ:    typ, redeliveryOf: strings.ToUpper(request), want: RunRedelivery, after: StateAccepted, thenPlainDuplicates: DuplicateRunning},
		"re-send of an id the store does not list": {
			typ: typ, redeliveryOf: request, want: IgnoreDisowned, after: "", thenPlainDuplicates: Run},
		"re-send of an accepted id": {
			before: func(t *testing.T, s *Store, id string) { accept(t, s, id, typ) },
			typ:    typ, redeliveryOf: request, want: DuplicateRunning, after: StateAccepted, thenPlainDuplicates: DuplicateRunning},
	} {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			id := newID()
			if tc.before != nil {
				tc.before(t, s, id)
			}
			wantIntake(t, s, id, tc.typ, tc.redeliveryOf, tc.want)
			check := func(s *Store) {
				t.Helper()
				if tc.after == "" {
					wantAbsent(t, s, id)
					return
				}
				wantState(t, s, id, tc.after)
			}
			check(s)
			abandon(s) // what was decided is on disk already
			s, _ = mustOpen(t, root, testAgent, c.options())
			check(s)
			wantIntake(t, s, strings.ToUpper(id), tc.typ, "", tc.thenPlainDuplicates)
		})
	}
}

// Every delivery of the bound re-send but the first finds the id accepted.
func TestBoundRedeliveryRunsOnce(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	id, request := newID(), newID()
	disown(t, s, id, request)
	wantIntake(t, s, id, "x", request, RunRedelivery)
	wantIntake(t, s, id, "x", request, DuplicateRunning)
	finish(t, s, id)
	wantIntake(t, s, id, "x", request, ReplayResult)
	wantIntake(t, s, id, "x", "", ReplayResult)
}

func TestIntakeOfOneIDFromManyDeliveriesRunsItOnce(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	for range 20 {
		id := newID()
		decisions := make([]IntakeDecision, 8)
		var deliveries sync.WaitGroup
		for i := range decisions {
			deliveries.Go(func() { decisions[i], _, _ = s.Intake(id, "x", "") })
		}
		deliveries.Wait()
		runs := 0
		for _, d := range decisions {
			switch d {
			case Run:
				runs++
			case DuplicateRunning:
			default:
				t.Fatalf("decisions %v", decisions)
			}
		}
		if runs != 1 {
			t.Fatalf("%d deliveries run the command, want 1", runs)
		}
	}
}

// The zero decision must not mean "run": a caller that drops the error is safe.
func TestIntakeThatCannotBeRecordedDoesNotRun(t *testing.T) {
	var zero IntakeDecision
	if zero != NotDurable {
		t.Fatalf("zero decision = %v", zero)
	}
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	id, resend, request, known := newID(), newID(), newID(), newID()
	disown(t, s, resend, request)
	accept(t, s, known, "x")
	failing := true
	watchSyncs(t, func(*os.File) error {
		if failing {
			return errors.New("input/output error")
		}
		return nil
	})
	for name, call := range map[string]func() (IntakeDecision, Identity, error){
		"unknown id":       func() (IntakeDecision, Identity, error) { return s.Intake(id, "x", "") },
		"bound redelivery": func() (IntakeDecision, Identity, error) { return s.Intake(resend, "x", request) },
	} {
		d, identity, err := call()
		if d != NotDurable || !errors.Is(err, ErrNotDurable) || !sameIdentity(identity, s.Identity()) {
			t.Fatalf("%s on a failing disk: %v, %+v, %v", name, d, identity, err)
		}
	}
	// What is already known needs no write to be answered.
	wantIntake(t, s, known, "x", "", DuplicateRunning)
	failing = false
	// The refusals left nothing behind that changes a later answer.
	wantIntake(t, s, resend, "x", request, RunRedelivery)
	wantIntake(t, s, id, "x", "", Run)
}

func TestIntakeRefusesWhatTheStoreCannotHold(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	for name, call := range map[string]func() (IntakeDecision, Identity, error){
		"not a UUID":       func() (IntakeDecision, Identity, error) { return s.Intake("mon-1", "x", "") },
		"UUID in braces":   func() (IntakeDecision, Identity, error) { return s.Intake("{"+newID()+"}", "x", "") },
		"type is too long": func() (IntakeDecision, Identity, error) { return s.Intake(newID(), strings.Repeat("x", 257), "") },
		"UUID without dash": func() (IntakeDecision, Identity, error) {
			return s.Intake(strings.ReplaceAll(newID(), "-", ""), "x", "")
		},
	} {
		if d, _, err := call(); d != NotDurable || !errors.Is(err, ErrInvalidCommand) {
			t.Errorf("%s: %v, %v", name, d, err)
		}
	}
}

func TestIntakeReturnsTheIdentityAfterARotation(t *testing.T) {
	s, _ := smallStore(t, t.TempDir(), newClocks(), 6)
	old := s.Identity()
	for range 6 {
		wantIntake(t, s, newID(), "x", "", Run)
	}
	trigger := newID()
	d, got, err := s.Intake(trigger, "x", "")
	must(t, err)
	wantUnrelated(t, got, old)
	if d != Run || !sameIdentity(got, s.Identity()) {
		t.Fatalf("Intake = %v under %+v; the store has %+v", d, got, s.Identity())
	}
	wantState(t, s, trigger, StateAccepted) // under the new identity
}

func TestIntakeOnAClosedStoreStillKnowsItsCommands(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	known := newID()
	accept(t, s, known, "x")
	must(t, s.Close())
	wantIntake(t, s, known, "x", "", DuplicateRunning)
	if d, _, err := s.Intake(newID(), "x", ""); d != NotDurable || !errors.Is(err, ErrNotDurable) {
		t.Fatalf("a closed store accepted a command: %v, %v", d, err)
	}
}

func TestUnfinishedListsOnlyAcceptedCommandsOldestFirst(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	if got := s.Unfinished(); len(got) != 0 {
		t.Fatalf("a new store has unfinished commands: %v", got)
	}
	first, second := newID(), newID()
	accept(t, s, first, "a")
	for _, end := range []func(id string){
		func(id string) { finish(t, s, id) },
		func(id string) { must(t, s.Acked(id)) },
	} {
		id := newID()
		accept(t, s, id, "x")
		end(id)
	}
	disown(t, s, newID(), newID())
	accept(t, s, second, "b")
	abandon(s)
	s, _ = mustOpen(t, root, testAgent, c.options())
	want := []CommandRef{{ID: first, Type: "a"}, {ID: second, Type: "b"}}
	if got := s.Unfinished(); !slices.Equal(got, want) {
		t.Fatalf("Unfinished = %v, want %v", got, want)
	}
}

// What the store knows can be asked while a write hangs on the disk with the
// store's lock held: the agent has to answer a duplicate then too.
func TestReadingDoesNotWaitForTheDisk(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	running, finished, disowned, request := newID(), newID(), newID(), newID()
	accept(t, s, running, "x")
	accept(t, s, finished, "x")
	finish(t, s, finished)
	disown(t, s, disowned, request)

	hung, resume := make(chan struct{}), make(chan struct{})
	var first sync.Once
	watchSyncs(t, func(*os.File) error { first.Do(func() { close(hung) }); <-resume; return nil })
	pending, done := newID(), make(chan struct{})
	go func() { defer close(done); _, _, _ = s.Intake(pending, "x", "") }()
	<-hung

	read := make(chan struct{})
	go func() {
		defer close(read)
		wantState(t, s, running, StateAccepted)
		wantAbsent(t, s, pending) // not on disk yet, so nobody may rely on it
		if got := s.Unfinished(); !slices.Equal(got, []CommandRef{{ID: running, Type: "x"}}) {
			t.Errorf("Unfinished = %v", got)
		}
		for _, tc := range []struct {
			id, typ, redeliveryOf string
			want                  IntakeDecision
		}{
			{running, "x", "", DuplicateRunning}, {finished, "x", "", ReplayResult}, {running, "y", "", DuplicateDone},
			{disowned, "x", "", IgnoreDisowned}, {disowned, "x", request, RunRedelivery}, {disowned, "x", newID(), IgnoreDisowned},
			{pending, "x", "", Run}, {newID(), "x", request, IgnoreDisowned}, {"mon-1", "x", "", NotDurable},
		} {
			if got := s.Preview(tc.id, tc.typ, tc.redeliveryOf); got != tc.want {
				t.Errorf("Preview(%s, %s, %q) = %v, want %v", tc.id, tc.typ, tc.redeliveryOf, got, tc.want)
			}
		}
	}()
	select {
	case <-read:
	case <-time.After(5 * time.Second):
		t.Error("reading waits for the disk")
	}
	close(resume)
	<-done
	<-read
	wantState(t, s, pending, StateAccepted)
}

// A reader never sees the store while a compaction or a rotation fills the new
// index.
func TestReadersSeeNoHalfFilledIndex(t *testing.T) {
	c := newClocks()
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.compactBytes = 1
	s, _ := mustOpen(t, t.TempDir(), testAgent, opts)
	watchSyncs(t, func(*os.File) error { return nil })
	var ids []string
	for range 50 {
		id := newID()
		accept(t, s, id, "x")
		ids = append(ids, id)
	}
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			select {
			case <-stop:
				return
			default:
			}
			if n := len(s.Unfinished()); n < len(ids) {
				t.Errorf("%d commands listed, want at least %d", n, len(ids))
				return
			}
		}
	}()
	for range 200 {
		id := newID()
		accept(t, s, id, "x")
		must(t, s.Acked(id))
	}
	close(stop)
	<-stopped
}
