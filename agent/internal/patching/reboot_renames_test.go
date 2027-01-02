package patching

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Pending file renames that a restart already failed to apply (#13881).

const (
	spoolSrc  = `\??\C:\Windows\System32\spool\drivers\x64\3\New\MXDWDRV.DLL`
	spoolDst  = `!\??\C:\Windows\System32\spool\drivers\x64\3\MXDWDRV.DLL`
	spoolSrc2 = `\??\C:\Windows\System32\spool\drivers\x64\3\New\PJLMON.DLL`
	spoolDst2 = `!\??\C:\Windows\System32\spool\drivers\x64\3\PJLMON.DLL`
	newSrc    = `\??\C:\Program Files\Vendor\new.dll`
	newDst    = `!\??\C:\Program Files\Vendor\app.dll`
)

var (
	bootA = renameBoot{ID: "windows:41", Time: 1_000_000}
	// bootB is the restart after bootA: a new kernel BootId and a later boot time.
	bootB = renameBoot{ID: "windows:42", Time: 1_090_000}
	bootC = renameBoot{ID: "windows:43", Time: 1_200_000}
)

// memRenameStore is an in-memory renameStore.
type memRenameStore struct {
	data    []byte
	loadErr error
	saveErr error
	saves   int
}

func (s *memRenameStore) Load() ([]byte, error) {
	if s.loadErr != nil {
		return nil, s.loadErr
	}
	if s.data == nil {
		return nil, os.ErrNotExist
	}
	return s.data, nil
}

func (s *memRenameStore) Save(data []byte) error {
	if s.saveErr != nil {
		return s.saveErr
	}
	s.saves++
	s.data = append([]byte(nil), data...)
	return nil
}

func newTestTracker(store renameStore, boot *renameBoot) *renameTracker {
	return newRenameTracker(store, func() (renameBoot, bool) {
		if boot == nil {
			return renameBoot{}, false
		}
		return *boot, true
	})
}

// fakeRebootRegistry is a windowsRebootRegistry with fixed contents: renames
// and readErr are PendingFileRenameOperations, renames2 and readErr2
// PendingFileRenameOperations2.
type fakeRebootRegistry struct {
	keys     map[string]bool
	renames  []string
	readErr  error
	renames2 []string
	readErr2 error
}

func (r fakeRebootRegistry) KeyExists(path string) bool { return r.keys[path] }

func (r fakeRebootRegistry) PendingFileRenames(value string) ([]string, error) {
	switch value {
	case pendingFileRenamesValue:
		return r.renames, r.readErr
	case pendingFileRenames2Value:
		return r.renames2, r.readErr2
	}
	return nil, errors.New("unexpected value " + value)
}

func TestRenameTrackerAcrossBoots(t *testing.T) {
	spool := []string{spoolSrc, spoolDst, spoolSrc2, spoolDst2}
	spoolPlusNew := append(append([]string(nil), spool...), newSrc, newDst)

	type observation struct {
		boot    *renameBoot
		entries []string
		want    int // renames a restart could still apply
	}
	b := func(r renameBoot) *renameBoot { return &r }
	tests := []struct {
		name string
		obs  []observation
	}{
		{"no state: every rename counts", []observation{
			{b(bootA), spool, 2},
		}},
		{"same renames across a restart are stale", []observation{
			{b(bootA), spool, 2},
			{b(bootB), spool, 0},
		}},
		{"stale stays stale for the rest of the boot and later boots", []observation{
			{b(bootA), spool, 2},
			{b(bootB), spool, 0},
			{b(bootB), spool, 0},
			{b(bootC), spool, 0},
		}},
		{"order and case do not make a rename new", []observation{
			{b(bootA), spool, 2},
			{b(bootB), []string{strings.ToUpper(spoolSrc2), spoolDst2, spoolSrc, strings.ToLower(spoolDst)}, 0},
		}},
		{"no restart yet: an agent restart in the same boot still counts", []observation{
			{b(bootA), spool, 2},
			{b(bootA), spool, 2},
		}},
		{"a rename added after the restart counts", []observation{
			{b(bootA), spool, 2},
			{b(bootB), spool, 0},
			{b(bootB), spoolPlusNew, 1},
		}},
		{"a rename added after the restart that survives the next one is stale", []observation{
			{b(bootA), spool, 2},
			{b(bootB), spoolPlusNew, 1},
			{b(bootC), spoolPlusNew, 0},
		}},
		{"a rename first seen in the boot is never stale in that boot", []observation{
			{b(bootA), spool, 2},
			{b(bootB), spoolPlusNew, 1},
			{b(bootB), spoolPlusNew, 1},
		}},
		{"renames that cleared and came back after a restart count", []observation{
			{b(bootA), spool, 2},
			{b(bootA), nil, 0},
			{b(bootB), spool, 2},
		}},
		{"a new BootId with a boot time under minRestartBootAdvance later is not a restart (resume)", []observation{
			{b(bootA), spool, 2},
			{&renameBoot{ID: "windows:42", Time: bootA.Time + 30}, spool, 2},
		}},
		{"a resume followed by a real restart: stale", []observation{
			{b(bootA), spool, 2},
			{&renameBoot{ID: "windows:42", Time: bootA.Time + 30}, spool, 2},
			{b(bootC), spool, 0},
		}},
		{"a resume followed by a clock change on the new BootId is not a restart", []observation{
			{b(bootA), spool, 2},
			{&renameBoot{ID: "windows:42", Time: bootA.Time + 30}, spool, 2},
			{&renameBoot{ID: "windows:42", Time: bootA.Time + 7200}, spool, 2},
		}},
		{"a moved boot time with the same BootId is not a restart (clock change)", []observation{
			{b(bootA), spool, 2},
			{&renameBoot{ID: bootA.ID, Time: bootA.Time + 3600}, spool, 2},
		}},
		{"a clock change followed by a real restart: stale", []observation{
			{b(bootA), spool, 2},
			{&renameBoot{ID: bootA.ID, Time: bootA.Time + 3600}, spool, 2},
			{b(bootC), spool, 0},
		}},
		{"no boot identity: every rename counts", []observation{
			{b(bootA), spool, 2},
			{nil, spool, 2},
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := &memRenameStore{}
			var boot *renameBoot
			tr := newTestTracker(store, nil)
			tr.boot = func() (renameBoot, bool) {
				if boot == nil {
					return renameBoot{}, false
				}
				return *boot, true
			}
			for i, o := range tt.obs {
				boot = o.boot
				if got := tr.applicable(o.entries); got != o.want {
					t.Fatalf("observation %d: applicable = %d, want %d", i, got, o.want)
				}
			}
		})
	}
}

func TestRenameTrackerWithoutBootIdentityLeavesStateAlone(t *testing.T) {
	store := &memRenameStore{}
	tr := newTestTracker(store, nil)
	if got := tr.applicable([]string{spoolSrc, spoolDst}); got != 1 {
		t.Fatalf("applicable = %d, want 1", got)
	}
	if store.saves != 0 {
		t.Fatalf("saved %d times without a boot identity", store.saves)
	}
}

func TestRenameTrackerUnreadableStateCountsEverything(t *testing.T) {
	store := &memRenameStore{data: []byte(`{}`), loadErr: &untrustedRecordError{errors.New("loose ACL")}}
	boot := bootA
	tr := newTestTracker(store, &boot)
	entries := []string{spoolSrc, spoolDst}
	if got := tr.applicable(entries); got != 1 {
		t.Fatalf("applicable = %d, want 1", got)
	}
	boot = bootB
	if got := tr.applicable(entries); got != 1 {
		t.Fatalf("after a restart with an unreadable state file: applicable = %d, want 1", got)
	}
	if store.saves != 0 {
		t.Fatalf("an untrusted state file was rewritten %d times", store.saves)
	}
}

func TestRenameTrackerCorruptStateCountsEverythingAndIsReplaced(t *testing.T) {
	for _, data := range []string{
		`not json`,
		`{"version":99,"boot":{"id":"windows:41","time":1000000},"seen":["0123456789abcdef"]}`,
		`{"version":1,"boot":{"id":"","time":1000000},"seen":["0123456789abcdef"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":1000000},"seen":["C:\\Windows"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":0},"seen":["0123456789abcdef"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":1000000},"seen":["fedcba9876543210","0123456789abcdef"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":1000000},"seen":["0123456789abcdef"],"stale":["fedcba9876543210"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":1000000},"seen":["0123456789abcdef"],"stale":["0123456789abcdef","0123456789abcdef"]}`,
		`{"version":1,"boot":{"id":"windows:41","time":1000000},"seen":["0123456789abcdef","fedcba9876543210"],"stale":["fedcba9876543210","0123456789abcdef"]}`,
	} {
		store := &memRenameStore{data: []byte(data)}
		boot := bootB
		entries := []string{spoolSrc, spoolDst}
		if got := newTestTracker(store, &boot).applicable(entries); got != 1 {
			t.Fatalf("%s: applicable = %d, want 1", data, got)
		}
		if store.saves != 1 {
			t.Fatalf("%s: corrupt state not replaced (saves = %d)", data, store.saves)
		}
		// The replacement is a usable state: a new process after a restart
		// reads it and finds the rename stale.
		boot = bootC
		if got := newTestTracker(store, &boot).applicable(entries); got != 0 {
			t.Fatalf("%s: after the replacement and a restart: applicable = %d, want 0", data, got)
		}
	}
}

func TestRenameTrackerWritesOnlyOnChange(t *testing.T) {
	store := &memRenameStore{}
	boot := bootA
	tr := newTestTracker(store, &boot)
	entries := []string{spoolSrc, spoolDst}
	for range 5 {
		tr.applicable(entries)
	}
	if store.saves != 1 {
		t.Fatalf("saves = %d across five identical reads, want 1", store.saves)
	}
}

func TestRenameTrackerFailedSaveStillAnswersFromMemory(t *testing.T) {
	store := &memRenameStore{saveErr: errors.New("disk full")}
	boot := bootA
	tr := newTestTracker(store, &boot)
	entries := []string{spoolSrc, spoolDst}
	if got := tr.applicable(entries); got != 1 {
		t.Fatalf("applicable = %d, want 1", got)
	}
	boot = bootB
	if got := tr.applicable(entries); got != 0 {
		t.Fatalf("after a restart: applicable = %d, want 0", got)
	}
}

func manyRenames(n int) []string {
	entries := make([]string, 0, 2*n)
	for i := range n {
		entries = append(entries, `\??\C:\x\file-`+strconv.Itoa(i), "")
	}
	return entries
}

func TestRenameTrackerTooManyRenamesCountsEverything(t *testing.T) {
	entries := manyRenames(maxTrackedRenames + 1)
	store := &memRenameStore{}
	boot := bootA
	tr := newTestTracker(store, &boot)
	if got := tr.applicable(entries); got != maxTrackedRenames+1 {
		t.Fatalf("applicable = %d, want %d", got, maxTrackedRenames+1)
	}
	boot = bootB
	if got := tr.applicable(entries); got != maxTrackedRenames+1 {
		t.Fatalf("after a restart: applicable = %d, want %d", got, maxTrackedRenames+1)
	}
	if store.saves != 0 {
		t.Fatalf("saved %d times for a list over the cap", store.saves)
	}
}

func TestRenameTrackerAtTheCapIsTracked(t *testing.T) {
	entries := manyRenames(maxTrackedRenames)
	store := &memRenameStore{}
	boot := bootA
	if got := newTestTracker(store, &boot).applicable(entries); got != maxTrackedRenames {
		t.Fatalf("applicable = %d, want %d", got, maxTrackedRenames)
	}
	if len(store.data) > maxRecordBytes {
		t.Fatalf("state file is %d bytes, over the %d-byte read limit", len(store.data), maxRecordBytes)
	}
	boot = bootB
	if got := newTestTracker(store, &boot).applicable(entries); got != 0 {
		t.Fatalf("after a restart, new process: applicable = %d, want 0", got)
	}
	// A state file over the cap is rejected on load.
	var st renameState
	if err := json.Unmarshal(store.data, &st); err != nil {
		t.Fatal(err)
	}
	st.Seen = append(st.Seen, "ffffffffffffffff")
	if st.valid() {
		t.Fatal("a state with more than maxTrackedRenames digests is valid")
	}
}

// The state file holds digests, never the paths themselves.
func TestRenameStateStoresNoPaths(t *testing.T) {
	store := &memRenameStore{}
	boot := bootA
	newTestTracker(store, &boot).applicable([]string{spoolSrc, spoolDst})
	if len(store.data) == 0 {
		t.Fatal("nothing saved")
	}
	lower := strings.ToLower(string(store.data))
	for _, frag := range []string{"spool", "mxdwdrv", "windows\\", `\\??`} {
		if strings.Contains(lower, frag) {
			t.Fatalf("state file contains %q: %s", frag, store.data)
		}
	}
}

// An agent restart or upgrade keeps what the previous process saw.
func TestRenameStateSurvivesAgentRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), pendingRenameStateFile)
	store := fileRenameStore{path: path, read: os.ReadFile}
	entries := []string{spoolSrc, spoolDst}

	boot := bootA
	if got := newTestTracker(store, &boot).applicable(entries); got != 1 {
		t.Fatalf("first process: applicable = %d, want 1", got)
	}
	// A second process in the same boot: nothing has had a restart to apply.
	if got := newTestTracker(store, &boot).applicable(entries); got != 1 {
		t.Fatalf("same boot, new process: applicable = %d, want 1", got)
	}
	// A third process after the restart.
	boot = bootB
	if got := newTestTracker(store, &boot).applicable(entries); got != 0 {
		t.Fatalf("after a restart, new process: applicable = %d, want 0", got)
	}
}

func TestDetectWindowsPendingReboot(t *testing.T) {
	stale := []string{spoolSrc, spoolDst}
	staleTracker := func(t *testing.T) *renameTracker {
		t.Helper()
		store := &memRenameStore{}
		boot := bootA
		tr := newTestTracker(store, &boot)
		tr.applicable(stale)
		boot = bootB
		return tr
	}
	tests := []struct {
		name        string
		reg         fakeRebootRegistry
		tracker     func(t *testing.T) *renameTracker
		want        bool
		wantReasons []string
	}{
		{
			name:    "only stale renames: not pending",
			reg:     fakeRebootRegistry{renames: stale},
			tracker: staleTracker,
			want:    false,
		},
		{
			name:        "Windows Update key with stale renames: pending",
			reg:         fakeRebootRegistry{keys: map[string]bool{wuRebootRequiredKey: true}, renames: stale},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Windows Update requires reboot"},
		},
		{
			name:        "Component Based Servicing key with stale renames: pending",
			reg:         fakeRebootRegistry{keys: map[string]bool{cbsRebootPendingKey: true}, renames: stale},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Component servicing reboot pending"},
		},
		{
			name:        "new rename after the restart: pending",
			reg:         fakeRebootRegistry{renames: append(append([]string(nil), stale...), newSrc, newDst)},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Pending file rename operations"},
		},
		{
			name: "no state file: renames pending",
			reg:  fakeRebootRegistry{renames: stale},
			tracker: func(*testing.T) *renameTracker {
				boot := bootB
				return newTestTracker(&memRenameStore{}, &boot)
			},
			want:        true,
			wantReasons: []string{"Pending file rename operations"},
		},
		{
			name: "no tracker: renames pending",
			reg:  fakeRebootRegistry{renames: stale},
			tracker: func(*testing.T) *renameTracker {
				return nil
			},
			want:        true,
			wantReasons: []string{"Pending file rename operations"},
		},
		{
			name:    "rename value unreadable: not pending",
			reg:     fakeRebootRegistry{readErr: os.ErrNotExist},
			tracker: staleTracker,
			want:    false,
		},
		{
			name:        "new rename in PendingFileRenameOperations2 alone: pending",
			reg:         fakeRebootRegistry{renames2: []string{newSrc, newDst}},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Pending file rename operations (v2)"},
		},
		{
			name:        "stale rename in the first value, new one in the second: pending for the second",
			reg:         fakeRebootRegistry{renames: stale, renames2: []string{newSrc, newDst}},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Pending file rename operations (v2)"},
		},
		{
			name:        "new renames in both values: pending for both",
			reg:         fakeRebootRegistry{renames: []string{newSrc, newDst}, renames2: []string{spoolSrc2, spoolDst2}},
			tracker:     staleTracker,
			want:        true,
			wantReasons: []string{"Pending file rename operations", "Pending file rename operations (v2)"},
		},
		{
			name:    "stale rename moved to the second value: not pending",
			reg:     fakeRebootRegistry{renames2: stale},
			tracker: staleTracker,
			want:    false,
		},
		{
			name:    "a key named PendingFileRenameOperations2 is not the value: not pending",
			reg:     fakeRebootRegistry{keys: map[string]bool{sessionManagerKey + `\PendingFileRenameOperations2`: true}},
			tracker: staleTracker,
			want:    false,
		},
		{
			name: "no tracker: renames in the second value pending",
			reg:  fakeRebootRegistry{renames2: stale},
			tracker: func(*testing.T) *renameTracker {
				return nil
			},
			want:        true,
			wantReasons: []string{"Pending file rename operations (v2)"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, reasons := detectWindowsPendingReboot(tt.reg, tt.tracker(t))
			if got != tt.want {
				t.Fatalf("pending = %v, want %v (reasons %v)", got, tt.want, reasons)
			}
			if strings.Join(reasons, "|") != strings.Join(tt.wantReasons, "|") {
				t.Fatalf("reasons = %v, want %v", reasons, tt.wantReasons)
			}
		})
	}
}

// The detector passes an absent value on, so the tracker sees renames clear.
func TestDetectWindowsPendingRebootRenamesClearAndReturn(t *testing.T) {
	stale := []string{spoolSrc, spoolDst}
	store := &memRenameStore{}
	boot := bootA
	tr := newTestTracker(store, &boot)

	steps := []struct {
		boot    renameBoot
		renames []string
		want    bool
	}{
		{bootA, stale, true},
		{bootB, nil, false},  // the restart applied it
		{bootB, stale, true}, // re-added in this boot: a restart has not had a go at it
		{bootC, stale, false},
	}
	for i, st := range steps {
		boot = st.boot
		got, _ := detectWindowsPendingReboot(fakeRebootRegistry{renames: st.renames}, tr)
		if got != st.want {
			t.Fatalf("step %d: pending = %v, want %v", i, got, st.want)
		}
	}
}

// An unreadable value is not an observation: the tracker keeps what it had.
func TestDetectWindowsPendingRebootReadErrorLeavesTracker(t *testing.T) {
	stale := []string{spoolSrc, spoolDst}
	store := &memRenameStore{}
	boot := bootA
	tr := newTestTracker(store, &boot)
	detectWindowsPendingReboot(fakeRebootRegistry{renames: stale}, tr)
	before := string(store.data)

	boot = bootB
	if got, _ := detectWindowsPendingReboot(fakeRebootRegistry{readErr: errors.New("access denied")}, tr); got {
		t.Fatal("an unreadable value reported pending")
	}
	if string(store.data) != before {
		t.Fatalf("state changed on a read error: %s -> %s", before, store.data)
	}
	if got, _ := detectWindowsPendingReboot(fakeRebootRegistry{renames: stale}, tr); got {
		t.Fatal("after the restart the rename should be stale")
	}
}

// PendingFileRenameOperations2 alone, across boots (#13927): a rename there that
// survives a restart is stale; once it goes and comes back, it counts again.
func TestDetectWindowsPendingRebootSecondValueAcrossBoots(t *testing.T) {
	r := []string{spoolSrc, spoolDst}
	boot := bootA
	tr := newTestTracker(&memRenameStore{}, &boot)

	steps := []struct {
		boot     renameBoot
		renames2 []string
		want     bool
	}{
		{bootA, r, true},
		{bootB, r, false},   // survived the restart: stale
		{bootB, nil, false}, // it went
		{bootB, r, true},    // and came back in this boot: a restart has not had a go at it
		{bootC, r, false},   // survived the next restart too
	}
	for i, st := range steps {
		boot = st.boot
		got, reasons := detectWindowsPendingReboot(fakeRebootRegistry{renames2: st.renames2}, tr)
		if got != st.want {
			t.Fatalf("step %d: pending = %v, want %v (reasons %v)", i, got, st.want, reasons)
		}
		if got && strings.Join(reasons, "|") != "Pending file rename operations (v2)" {
			t.Fatalf("step %d: reasons = %v", i, reasons)
		}
	}
}

// Both values are one observation (#13927): an empty second value must not
// clear the history of the first, and the other way round.
func TestDetectWindowsPendingRebootBothValuesShareHistory(t *testing.T) {
	stale1 := []string{spoolSrc, spoolDst}
	stale2 := []string{spoolSrc2, spoolDst2}
	boot := bootA
	tr := newTestTracker(&memRenameStore{}, &boot)

	steps := []struct {
		boot              renameBoot
		renames, renames2 []string
		want              []string
	}{
		{bootA, stale1, stale2, []string{"Pending file rename operations", "Pending file rename operations (v2)"}},
		{bootB, stale1, stale2, nil}, // both survived the restart
		{bootB, stale1, nil, nil},    // the second value emptied: the first's rename is still stale
		{bootB, stale1, nil, nil},
		{bootB, nil, stale2, []string{"Pending file rename operations (v2)"}}, // gone and back: counts
		{bootB, stale1, []string{newSrc, newDst}, []string{"Pending file rename operations", "Pending file rename operations (v2)"}},
		{bootC, stale1, []string{newSrc, newDst}, nil},
	}
	for i, st := range steps {
		boot = st.boot
		got, reasons := detectWindowsPendingReboot(fakeRebootRegistry{renames: st.renames, renames2: st.renames2}, tr)
		if got != (len(st.want) > 0) || strings.Join(reasons, "|") != strings.Join(st.want, "|") {
			t.Fatalf("step %d: pending = %v, reasons = %v, want %v", i, got, reasons, st.want)
		}
	}
}

// An unreadable second value leaves the tracker alone and counts the first
// value's renames in full; the unreadable value itself counts as none.
func TestDetectWindowsPendingRebootSecondValueReadError(t *testing.T) {
	stale := []string{spoolSrc, spoolDst}
	store := &memRenameStore{}
	boot := bootA
	tr := newTestTracker(store, &boot)
	detectWindowsPendingReboot(fakeRebootRegistry{renames: stale}, tr)
	before := string(store.data)

	boot = bootB
	got, reasons := detectWindowsPendingReboot(fakeRebootRegistry{renames: stale, readErr2: errors.New("access denied")}, tr)
	if !got || strings.Join(reasons, "|") != "Pending file rename operations" {
		t.Fatalf("pending = %v, reasons = %v; want the first value counted in full", got, reasons)
	}
	if string(store.data) != before {
		t.Fatalf("state changed on a read error: %s -> %s", before, store.data)
	}
	if got, _ := detectWindowsPendingReboot(fakeRebootRegistry{readErr: errors.New("access denied"), renames2: []string{newSrc, newDst}}, tr); !got {
		t.Fatal("a new rename in the second value was not counted while the first was unreadable")
	}
	if got, _ := detectWindowsPendingReboot(fakeRebootRegistry{readErr: errors.New("access denied"), readErr2: errors.New("access denied")}, tr); got {
		t.Fatal("two unreadable values reported pending")
	}
	if string(store.data) != before {
		t.Fatalf("state changed on a read error: %s -> %s", before, store.data)
	}
	if got, _ := detectWindowsPendingReboot(fakeRebootRegistry{renames: stale}, tr); got {
		t.Fatal("after the restart the rename should be stale")
	}
}
