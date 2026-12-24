package userhelper

import (
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/tccdiag"
)

// cachingMac is a fakeMac whose processes keep the Screen Recording and
// Accessibility answers of their start, as macOS does. real is what is
// granted; Full Disk Access is read live. The TCC database is unreadable
// unless a test replaces tccDiagnoseFn.
type cachingMac struct {
	*fakeMac
	real        ipc.TCCStatus
	agentNotice bool
	busy        string
	loop        *tccCheckLoop
	restarts    []time.Time
	reported    []ipc.TCCStatus // at each check that was not cut short by a restart
}

func (c *cachingMac) selfRestartBusy() string    { return c.busy }
func (c *cachingMac) holdForSelfRestart() string { return c.busy }

func unreadDiagnosis(services []tccdiag.Service) tccdiag.Diagnosis {
	d := tccdiag.Diagnosis{Verdict: tccdiag.VerdictUnobservable}
	for _, s := range services {
		d.Services = append(d.Services, tccdiag.ServiceDiagnosis{Service: s, Verdict: tccdiag.VerdictUnobservable})
	}
	return d
}

func newCachingMac(t *testing.T, st ipc.TCCStatus) *cachingMac {
	t.Helper()
	c := &cachingMac{fakeMac: newFakeMac(t, st), real: st}
	c.guard = c
	tccDiagnoseFn = unreadDiagnosis
	t.Cleanup(resetSelfRestartSignalForTest())
	c.respawn()
	return c
}

// respawn is a new helper process.
func (c *cachingMac) respawn() {
	resetSelfRestartSignalForTest()
	EnableSelfRestart()
	c.st = c.real
	c.loop = c.start(ipc.HelperBinaryDesktopHelper, c.agentNotice)
}

// step is one check, followed by launchd's respawn and the new process's
// first check when the helper asked to be restarted.
func (c *cachingMac) step() {
	c.t.Helper()
	for range 3 {
		c.st.FullDiskAccess = c.real.FullDiskAccess
		c.loop.check()
		select {
		case <-selfRestartCh:
		default:
			c.reported = append(c.reported, c.st)
			return
		}
		c.restarts = append(c.restarts, c.now)
		c.now = c.now.Add(5 * time.Second)
		c.respawn()
	}
	c.t.Fatal("a new process restarted at its first check")
}

// live runs the helper for d at the loop's own pace.
func (c *cachingMac) live(d time.Duration) {
	c.t.Helper()
	for end := c.now.Add(d); c.now.Before(end); {
		c.step()
		c.now = c.now.Add(c.loop.nextInterval(c.now.Sub(c.loop.startedAt)))
	}
}

// reconnect is a new loop in the same process.
func (c *cachingMac) reconnect() {
	c.loop = c.connect(ipc.HelperBinaryDesktopHelper, c.agentNotice)
}

func (c *cachingMac) grant(sr, ax bool) {
	if sr {
		c.real.ScreenRecording, c.real.ScreenRecordingState = true, "granted"
	}
	c.real.Accessibility = c.real.Accessibility || ax
}

// Finding A of the lab run: Screen Recording and Accessibility granted as
// macOS asks, Full Disk Access not. The dialog names only what is missing,
// and macOS is not asked again.
func TestDialogNamesOnlyWhatAFreshProcessFindsMissing(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(3 * time.Minute) // asked for both
	c.grant(true, true)
	c.live(2 * time.Hour)
	if want := [][]string{{macperm.FullDiskAccess}}; !reflect.DeepEqual(c.dialogs, want) {
		t.Fatalf("dialogs = %v, want exactly %v", c.dialogs, want)
	}
	if len(c.axAsked) != 1 || len(c.srAsked) != 1 {
		t.Fatalf("asked Accessibility %d times and Screen Recording %d, want once each", len(c.axAsked), len(c.srAsked))
	}
	if len(c.restarts) != 1 {
		t.Fatalf("restarted at %v, want one restart for the dialog", c.restarts)
	}
	if last := c.reported[len(c.reported)-1]; !last.Accessibility || !last.ScreenRecording {
		t.Fatalf("still reports %+v", last)
	}
}

// The person answers late: the next Accessibility request is replaced by a
// fresh look, which finds the grant.
func TestAccessibilityIsNotAskedAgainOnceGranted(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(8 * time.Minute)
	if len(c.dialogs) != 1 || len(c.dialogs[0]) != 3 {
		t.Fatalf("dialogs = %v, want one that names all three", c.dialogs)
	}
	c.grant(false, true)
	c.live(72 * time.Hour)
	if len(c.axAsked) != 1 {
		t.Fatalf("asked %d times, want 1", len(c.axAsked))
	}
}

// With everything really missing the requests keep their pace, and each
// repeat comes from a process whose readings are fresh. The restart leaves
// the prompts on: no quiet mode.
func TestAccessibilityRepeatsComeFromAFreshProcess(t *testing.T) {
	c := newCachingMac(t, denied())
	var ages []time.Duration
	ask := requestAccessibilityFn
	requestAccessibilityFn = func() bool { ages = append(ages, c.now.Sub(helperStartedAt)); return ask() }
	var dialogAge time.Duration
	show := showTCCDialogFn
	showTCCDialogFn = func(m []string) { dialogAge = c.now.Sub(helperStartedAt); show(m) }

	c.live(40 * time.Minute)
	if len(c.axAsked) != accessibilityBurstTries {
		t.Fatalf("asked %d times in the first 40 minutes, want %d", len(c.axAsked), accessibilityBurstTries)
	}
	c.live(47 * time.Hour)
	if n := len(c.axAsked) - accessibilityBurstTries; n < 1 || n > 2 {
		t.Fatalf("asked %d more times in two days, want one a day", n)
	}
	for i, age := range ages[1:] {
		if age > tccFreshReadingLimit {
			t.Errorf("repeat %d came from a process %s old", i+1, age)
		}
	}
	if len(c.dialogs) != 1 || dialogAge > tccFreshReadingLimit {
		t.Fatalf("%d dialogs, from a process %s old", len(c.dialogs), dialogAge)
	}
	if want := len(c.axAsked) - 1 + 1; len(c.restarts) != want {
		t.Fatalf("%d restarts for %d repeats and one dialog", len(c.restarts), len(c.axAsked)-1)
	}
	if mem := c.store.(*memRestartStore); mem.saves != 0 {
		t.Fatal("wrote to the stale-denial restart's record")
	}
}

// The restart for a daily Accessibility repeat is a new helper start, but not
// one that asks for Screen Recording again: a helper that never restarted
// would have asked once.
func TestFreshRestartsDoNotRepeatTheScreenRecordingRequest(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(7 * 24 * time.Hour)
	if len(c.restarts) < 7 {
		t.Fatalf("%d restarts in a week, want at least one a day", len(c.restarts))
	}
	if len(c.srAsked) != 1 {
		t.Fatalf("asked for Screen Recording %d times in a week, want once", len(c.srAsked))
	}
	// A start of any other kind, such as a sign-in, still asks once it is due.
	c.now = c.now.Add(tccFreshRestartResume)
	c.respawn()
	if len(c.srAsked) != 2 {
		t.Fatalf("asked %d times after an ordinary start, want 2", len(c.srAsked))
	}
}

// A process whose start lies after the clock's time is of unknown age, so its
// readings do not count as fresh.
func TestFreshReadingWithTheClockMovedBack(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(5 * time.Minute)
	c.loop.fresh.startedAt = c.now.Add(time.Hour)
	if got := c.loop.fresh.before(freshActionAccessibility); got != freshRestarting {
		t.Fatalf("outcome %v, want a restart", got)
	}
}

// A restart must not start the two-minute reminders over.
func TestFreshRestartsDoNotMultiplyReminders(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(40 * time.Minute)
	c.toasts = nil
	c.live(48 * time.Hour)
	if n := len(c.toasts); n < 24 || n > 60 {
		t.Fatalf("%d reminders in two days, want about one an hour", n)
	}
}

// A busy helper neither restarts nor asks nor shows the dialog, looks again
// soon, and does it once idle.
func TestFreshRestartWaitsWhileBusy(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(4 * time.Minute)
	asked := len(c.axAsked)
	c.busy = "remote desktop session active"
	c.live(10 * time.Minute) // the dialog and a repeated request come due
	if len(c.restarts) != 0 || len(c.axAsked) != asked || len(c.dialogs) != 0 || len(c.toasts) != 0 {
		t.Fatalf("while busy: %d restarts, %d requests, dialogs %v, toasts %v", len(c.restarts), len(c.axAsked)-asked, c.dialogs, c.toasts)
	}
	if n := len(c.fresh.(*memRestartStore).h.Restarts); n != 0 {
		t.Fatalf("%d restarts on record although none happened", n)
	}
	if got := c.loop.nextInterval(2 * time.Hour); got != tccSelfRestartBusyRecheck {
		t.Fatalf("next check in %s, want %s", got, tccSelfRestartBusyRecheck)
	}
	c.busy = ""
	c.step()
	c.live(3 * time.Minute)
	if len(c.axAsked) != asked+1 || len(c.dialogs) != 1 || len(c.restarts) == 0 || len(c.restarts) > 2 {
		t.Fatalf("once idle: %d restarts, %d requests, dialogs %v; want both actions", len(c.restarts), len(c.axAsked)-asked, c.dialogs)
	}
}

// While busy the checks come sooner, but not the reminders, and the sooner
// checks end with the reason for them, also when no action is due any more.
func TestBusyHoldNeitherMultipliesRemindersNorOutlivesItsReason(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(40 * time.Minute)
	c.loop.afterFreshRestart = false // an ordinary start, such as a login
	c.live(24 * time.Hour)
	c.loop.afterFreshRestart = false
	c.busy = "remote desktop session active"
	c.toasts = nil
	c.live(3 * time.Hour)
	if n := len(c.toasts); n > 4 {
		t.Fatalf("%d reminders in a three-hour session, want about one an hour", n)
	}
	if got := c.loop.nextInterval(3 * time.Hour); got != tccSelfRestartBusyRecheck {
		t.Fatalf("next check in %s: nothing was held, so this test shows nothing", got)
	}
	c.real.FullDiskAccess = true // the technician switches it on: the database can be read
	tccDiagnoseFn = func(services []tccdiag.Service) tccdiag.Diagnosis {
		d := unreadDiagnosis(services)
		for i := range d.Services {
			d.Services[i].Observed, d.Services[i].Verdict = true, tccdiag.VerdictNotGranted
		}
		return d
	}
	c.step()
	if got := c.loop.nextInterval(3 * time.Hour); got != tccCheckInterval {
		t.Fatalf("next check in %s after the hold ended, want %s", got, tccCheckInterval)
	}
}

// Work that arrives while the record is written wins; the record is undone.
func TestFreshRestartGivesTheRecordBackWhenWorkArrives(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(5 * time.Minute)
	calls := 0
	c.loop.fresh.guard = &gateHarness{busyFn: func() string {
		calls++
		if calls == 1 {
			return ""
		}
		return "dialog or command in progress"
	}}
	c.now = c.now.Add(tccFastCheckInterval)
	c.step()
	if len(c.restarts) != 0 || len(c.dialogs) != 0 {
		t.Fatalf("restarts %v, dialogs %v although work arrived", c.restarts, c.dialogs)
	}
	if calls != 2 {
		t.Fatalf("busy was checked %d times, want before the record and after it", calls)
	}
	if rec := c.fresh.(*memRestartStore).h.Restarts; len(rec) != 0 {
		t.Fatalf("record not rolled back: %+v", rec)
	}
}

// The helper's own dialog, left open by an earlier connection's loop, counts
// as busy: a restart would take it off the screen.
func TestFreshRestartWaitsForTheHelpersOwnDialog(t *testing.T) {
	c := newCachingMac(t, denied())
	permissionDialogOpen.Store(true)
	t.Cleanup(func() { permissionDialogOpen.Store(false) })
	c.live(20 * time.Minute)
	if len(c.restarts) != 0 {
		t.Fatalf("restarted at %v under its own dialog", c.restarts)
	}
}

// What cannot be recorded does not restart. The person still hears of what is
// missing, through the reminder.
func TestFreshRestartNeedsARecord(t *testing.T) {
	for name, store := range map[string]*memRestartStore{
		"unwritable": {saveErr: errors.New("read-only")},
		"unreadable": {loadErr: errors.New("permission denied"), saveErr: errors.New("permission denied")},
	} {
		t.Run(name, func(t *testing.T) {
			c := newCachingMac(t, denied())
			c.fresh = store
			c.respawn()
			c.live(48 * time.Hour)
			if len(c.restarts) != 0 {
				t.Fatalf("restarted %d times without a record", len(c.restarts))
			}
			if len(c.axAsked) != 1 || len(c.dialogs) != 0 {
				t.Fatalf("acted on a reading that may be stale: %d requests, dialogs %v", len(c.axAsked), c.dialogs)
			}
			if len(c.toasts) == 0 {
				t.Fatal("the person was told nothing")
			}
		})
	}
}

// A damaged record is replaced by one that has everything used just now.
func TestFreshRestartReplacesACorruptRecord(t *testing.T) {
	c := newCachingMac(t, denied())
	path := filepath.Join(t.TempDir(), tccFreshRestartRecordName)
	c.fresh = fileTCCRestartStore{path: path}
	c.respawn()
	c.live(5 * time.Minute)
	writeMarker(t, path, "{not json")
	c.step()
	if len(c.restarts) != 0 {
		t.Fatal("restarted on a corrupt record")
	}
	h, err := c.fresh.Load()
	if err != nil || len(h.Restarts) == 0 {
		t.Fatalf("record after the reset = %+v, %v", h, err)
	}
	c.live(26 * time.Hour)
	if len(c.restarts) == 0 {
		t.Fatal("the restarts stayed off for good")
	}
}

// A clock that was ahead when a restart was recorded holds the next one for
// one interval at most, not until the clock catches up.
func TestFreshRestartRecordFromTheFuture(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(4 * time.Minute)
	if err := c.fresh.Save(history(tccRestartRecord{At: c.now.AddDate(5, 0, 0), Fingerprint: freshActionAccessibility},
		tccRestartRecord{At: c.now, Fingerprint: freshActionDialog})); err != nil {
		t.Fatal(err)
	}
	c.live(10 * time.Minute) // due from minute 11
	if len(c.restarts) != 0 {
		t.Fatalf("restarted at %v on a record from the future", c.restarts)
	}
	c.live(26 * time.Hour)
	if n := len(c.restarts); n < 1 || n > accessibilityBurstTries {
		t.Fatalf("%d restarts in the next day", n)
	}
}

// Nothing missing, a readable database, or macOS 26's unverified Screen
// Recording: no restart, and the same requests and messages as without the
// gate.
func TestNoFreshRestartWithoutAnUnreadDenial(t *testing.T) {
	readable := func(services []tccdiag.Service) tccdiag.Diagnosis {
		d := unreadDiagnosis(services)
		d.Verdict = tccdiag.VerdictNotGranted
		for i := range d.Services {
			d.Services[i].Observed, d.Services[i].Verdict = true, tccdiag.VerdictNotGranted
		}
		return d
	}
	// The row was read, only its stored requirement could not be checked.
	unchecked := func(services []tccdiag.Service) tccdiag.Diagnosis {
		d := unreadDiagnosis(services)
		for i := range d.Services {
			d.Services[i].Observed = true
		}
		return d
	}
	for name, tc := range map[string]struct {
		st       ipc.TCCStatus
		diagnose func([]tccdiag.Service) tccdiag.Diagnosis
	}{
		"nothing missing":                {ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true, FullDiskAccess: true}, unreadDiagnosis},
		"only Full Disk Access":          {ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "granted", Accessibility: true}, unreadDiagnosis},
		"unverified Screen Recording":    {ipc.TCCStatus{ScreenRecording: true, ScreenRecordingState: "unknown", Accessibility: true}, unreadDiagnosis},
		"not capturable, unverified":     {ipc.TCCStatus{ScreenRecordingState: "unknown", Accessibility: true}, unreadDiagnosis},
		"readable database":              {denied(), readable},
		"readable, requirement unusable": {denied(), unchecked},
	} {
		for _, agentNotice := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, agent notice %v", name, agentNotice), func(t *testing.T) {
				run := func(gated bool) (*cachingMac, []time.Time) {
					c := newCachingMac(t, tc.st)
					tccDiagnoseFn = tc.diagnose
					c.agentNotice = agentNotice
					c.respawn()
					if !gated {
						c.loop.fresh = nil
					}
					c.live(50 * time.Hour)
					return c, c.axAsked
				}
				with, asked := run(true)
				without, askedBefore := run(false)
				if len(with.restarts) != 0 {
					t.Fatalf("restarted at %v", with.restarts)
				}
				if !reflect.DeepEqual(asked, askedBefore) || !reflect.DeepEqual(with.dialogs, without.dialogs) || !reflect.DeepEqual(with.toasts, without.toasts) {
					t.Fatalf("behaviour changed: requests %v/%v, dialogs %v/%v, %d/%d toasts",
						asked, askedBefore, with.dialogs, without.dialogs, len(with.toasts), len(without.toasts))
				}
			})
		}
	}
}

// Only a helper that is relaunched may do this: without the opt-in the
// actions run as before, and never through a restart.
func TestNoFreshGateWithoutTheOptIn(t *testing.T) {
	m := newFakeMac(t, denied())
	tccDiagnoseFn = unreadDiagnosis
	t.Cleanup(resetSelfRestartSignalForTest())
	l := m.startDesktop()
	if l.fresh != nil {
		t.Fatal("a gate in a process that did not opt in")
	}
	m.run(l, time.Hour, tccFastCheckInterval)
	if len(m.axAsked) != accessibilityBurstTries || len(m.dialogs) != 1 {
		t.Fatalf("%d requests, dialogs %v", len(m.axAsked), m.dialogs)
	}
	EnableSelfRestart()
	if m.start(ipc.HelperBinaryUserHelper, false).fresh != nil {
		t.Fatal("a gate for the user helper")
	}
}

// The process counts, not the connection: a reconnect starts a new loop in a
// process whose readings are old.
func TestFreshnessIsTheProcesssNotTheLoops(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(13 * time.Minute) // Accessibility on record twice, the dialog shown
	started, asked, restarts := helperStartedAt, len(c.axAsked), len(c.restarts)
	c.now = c.now.Add(10 * time.Minute)
	c.reconnect()
	if !c.loop.fresh.startedAt.Equal(started) {
		t.Fatalf("the gate counts from %s, want the process's start %s", c.loop.fresh.startedAt, started)
	}
	c.step()
	if len(c.restarts) != restarts+1 || len(c.axAsked) != asked+1 {
		t.Fatalf("%d more restarts and %d more requests, want one of each", len(c.restarts)-restarts, len(c.axAsked)-asked)
	}
}

// The agent shows the notice: by the time it names the two permissions, the
// report it reads comes from a fresh process.
func TestAgentNamesPermissionsFromAFreshReport(t *testing.T) {
	c := newCachingMac(t, denied())
	c.agentNotice = true
	c.respawn()
	first := c.now
	c.live(3 * time.Minute)
	c.grant(true, true)
	for c.now.Sub(first) < macperm.DialogGrace {
		c.live(time.Minute)
	}
	c.reported = nil
	c.step()
	if len(c.restarts) != 1 || len(c.reported) != 1 || !c.reported[0].Accessibility || !c.reported[0].ScreenRecording {
		t.Fatalf("restarts %v, reported %+v; the first report after the grace must be fresh", c.restarts, c.reported)
	}

	// Still missing: once per user, and the reports go on.
	c = newCachingMac(t, denied())
	c.agentNotice = true
	c.respawn()
	c.live(8 * time.Minute)
	if len(c.restarts) != 1 {
		t.Fatalf("restarts %v, want one for the notice", c.restarts)
	}
	n := 0
	c.live(72 * time.Hour)
	for _, r := range c.fresh.(*memRestartStore).h.Restarts {
		if r.Fingerprint == freshActionNotice {
			n++
		}
	}
	if n != 1 || len(c.dialogs) != 0 {
		t.Fatalf("%d notice restarts, dialogs %v", n, c.dialogs)
	}
}

// The two self-restarts share nothing: neither uses the other's budget,
// memory of grant states, or quiet mode.
func TestTheTwoSelfRestartsAreIndependent(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(24 * time.Minute)
	if len(c.restarts) < 2 {
		t.Fatalf("restarts %v, want some to start from", c.restarts)
	}
	freshBefore := len(c.fresh.(*memRestartStore).h.Restarts)

	// Full Disk Access arrives: the database now shows a stale denial.
	tccDiagnoseFn = func([]tccdiag.Service) tccdiag.Diagnosis { return *unexplainedDiagnosis(100) }
	n := len(c.restarts)
	c.step()
	c.now = c.now.Add(tccFastCheckInterval)
	c.step()
	if len(c.restarts) != n+1 {
		t.Fatal("the stale-denial restart was held back by the fresh-reading ones")
	}
	if got := len(c.store.(*memRestartStore).h.Restarts); got != 1 {
		t.Fatalf("%d restarts in the stale-denial record, want its own only", got)
	}
	if got := len(c.fresh.(*memRestartStore).h.Restarts); got != freshBefore {
		t.Fatal("the stale-denial restart was counted among the fresh-reading ones")
	}
	if c.loop.policy.promptAccessibility {
		t.Fatal("the stale-denial restart lost its quiet mode")
	}
}

// The bound: whatever goes missing and comes back, however often the helper
// crashes, is respawned or cannot act, and also when the clock is set back,
// the restarts stay within the limits of the actions, and never follow a start
// sooner than the freshness limit.
func TestFreshRestartsAreBounded(t *testing.T) {
	const days = 6
	for seed := range int64(40) {
		rng := rand.New(rand.NewSource(seed))
		c := newCachingMac(t, denied())
		c.agentNotice = seed%2 == 0
		c.respawn()
		elapsed := time.Duration(0)
		for elapsed < days*24*time.Hour {
			switch rng.Intn(12) {
			case 0:
				c.real.Accessibility = !c.real.Accessibility
			case 1:
				c.real.ScreenRecording = !c.real.ScreenRecording
				c.real.ScreenRecordingState = map[bool]string{true: "granted", false: "denied"}[c.real.ScreenRecording]
			case 2:
				c.real.ScreenRecording, c.real.ScreenRecordingState = false, "unknown"
			case 3, 4: // a crash, or a login
				c.agentNotice = rng.Intn(2) == 0
				c.respawn()
			case 5: // the request and dialog markers are lost
				_ = os.Remove(c.markers.accessibility)
				_ = os.Remove(c.markers.dialogShown)
			case 6:
				c.now = c.now.Add(-time.Duration(rng.Intn(180)) * time.Minute) // the clock is set back
			case 7:
				c.busy = map[bool]string{true: "busy"}[rng.Intn(3) == 0]
			}
			started := helperStartedAt
			n := len(c.restarts)
			c.step()
			if len(c.restarts) > n {
				if age := c.restarts[n].Sub(started); age >= 0 && age <= tccFreshReadingLimit {
					t.Fatalf("seed %d: restarted a process %s old", seed, age)
				}
			}
			if len(c.restarts) > n+1 {
				t.Fatalf("seed %d: a restarted process restarted at once", seed)
			}
			d := time.Duration(1+rng.Intn(20)) * time.Minute
			c.now, elapsed = c.now.Add(d), elapsed+d
		}
		// Accessibility: the burst, then one a day; one each for the dialog
		// and the notice.
		if most := accessibilityBurstTries + days + 2; len(c.restarts) > most {
			t.Fatalf("seed %d: %d restarts in %d days, want at most %d", seed, len(c.restarts), days, most)
		}
	}
}

// The worst case: every process dies before it can act, so the action stays
// due for ever.
func TestFreshRestartsAreBoundedWhenTheActionNeverHappens(t *testing.T) {
	c := newCachingMac(t, denied())
	c.live(3 * time.Minute)
	for range 3 * 24 * 12 { // three days
		c.loop.fresh.startedAt = c.now.Add(-time.Hour) // old, whatever happened
		c.loop.check()
		select {
		case <-selfRestartCh:
			c.restarts = append(c.restarts, c.now)
			c.respawn() // and dies at once
		default:
		}
		c.now = c.now.Add(5 * time.Minute)
	}
	if most := accessibilityBurstTries + 3 + 2; len(c.restarts) == 0 || len(c.restarts) > most {
		t.Fatalf("%d restarts in three days, want 1 to %d", len(c.restarts), most)
	}
	if len(c.axAsked) != 1 || strings.Contains(fmt.Sprint(c.dialogs), macperm.Accessibility) {
		t.Fatalf("acted from an old process: %d requests, dialogs %v", len(c.axAsked), c.dialogs)
	}
}
