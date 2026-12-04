package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/volinfo"
)

// W02 of #13125: with no backup_staging_dir, the helper picks a staging
// volume per VM. These tests fake the host's volumes as temp directories,
// each its own "volume" with the free space, size and system flag given.

type fakeStagingVolume struct {
	name     string
	free     int64
	total    int64
	system   bool
	notFixed bool
	unread   bool
}

type fakeStagingHost struct {
	roots map[string]string // name -> root dir
	vols  map[string]fakeStagingVolume
}

// root is the fake volume's root directory.
func (h *fakeStagingHost) root(name string) string { return h.roots[name] }

// stagingDir is the default staging directory the helper creates there.
func (h *fakeStagingHost) stagingDir(name string) string {
	return hypervDefaultStagingDir(h.roots[name], h.vols[h.roots[name]].system)
}

// volumeOf is the fake volume root holding dir, or "" when none does.
func (h *fakeStagingHost) volumeOf(dir string) string {
	best := ""
	for _, root := range h.roots {
		if (dir == root || strings.HasPrefix(dir, root+string(filepath.Separator))) && len(root) > len(best) {
			best = root
		}
	}
	return best
}

// stubStagingHost replaces the volume seams with vols. A directory outside
// every fake volume reads as a large non-system volume, so a configured
// staging dir or import dir from t.TempDir() keeps working.
func stubStagingHost(t *testing.T, vols ...fakeStagingVolume) *fakeStagingHost {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := &fakeStagingHost{roots: map[string]string{}, vols: map[string]fakeStagingVolume{}}
	var mounts []string
	for _, v := range vols {
		root := filepath.Join(base, v.name)
		if err := os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
		h.roots[v.name] = root
		h.vols[root] = v
		mounts = append(mounts, root)
	}
	prevFixed, prevIsFixed := hypervFixedVolumes, hypervIsFixedDrive
	prevSpace, prevSystem, prevKey := hypervVolumeSpace, hypervIsSystemVolume, hypervVolumeKey
	t.Cleanup(func() {
		hypervFixedVolumes, hypervIsFixedDrive = prevFixed, prevIsFixed
		hypervVolumeSpace, hypervIsSystemVolume, hypervVolumeKey = prevSpace, prevSystem, prevKey
	})
	hypervFixedVolumes = func() ([]string, error) { return mounts, nil }
	hypervIsFixedDrive = func(root string) bool { return !h.vols[root].notFixed }
	hypervVolumeKey = func(dir string) string {
		if root := h.volumeOf(dir); root != "" {
			return root
		}
		return filepath.Clean(dir)
	}
	hypervVolumeSpace = func(dir string) (volinfo.Info, error) {
		root := h.volumeOf(dir)
		if root == "" {
			return volinfo.Info{Root: dir, Free: 10_000 * gib, Total: 20_000 * gib}, nil
		}
		v := h.vols[root]
		if v.unread {
			return volinfo.Info{}, errors.New("Access is denied.")
		}
		return volinfo.Info{Root: root, Free: v.free, Total: v.total}, nil
	}
	hypervIsSystemVolume = func(root string) bool { return h.vols[h.volumeOf(root)].system }
	return h
}

func TestHypervDefaultStagingDir(t *testing.T) {
	root := filepath.Join("vol")
	if got, want := hypervDefaultStagingDir(root, true), filepath.Join(root, "ProgramData", "Breeze", "backup-staging"); got != want {
		t.Fatalf("system volume: %q, want %q", got, want)
	}
	if got, want := hypervDefaultStagingDir(root, false), filepath.Join(root, "Breeze", "backup-staging"); got != want {
		t.Fatalf("data volume: %q, want %q", got, want)
	}
}

func candidateRoots(cands []hypervStagingCandidate) []string {
	out := make([]string, 0, len(cands))
	for _, c := range cands {
		out = append(out, filepath.Base(c.Root))
	}
	return out
}

func TestRankHypervStagingCandidates(t *testing.T) {
	// Every volume is 1 TiB: headroom is 102.4 GiB (10%) on a data volume and
	// 153.6 GiB (15%) on the system volume.
	const tib = 1024 * gib
	cases := []struct {
		name      string
		vols      []fakeStagingVolume
		vmOn      string
		want      []string
		wantFirst string
	}{
		{
			name: "the VM's own volume wins when it fits, even with less free",
			vols: []fakeStagingVolume{{name: "C", free: 900 * gib, total: tib, system: true}, {name: "D", free: 300 * gib, total: tib}, {name: "E", free: 800 * gib, total: tib}},
			vmOn: "D", want: []string{"D", "E", "C"},
		},
		{
			name: "the VM's volume does not fit: data volumes by most free",
			vols: []fakeStagingVolume{{name: "C", free: 900 * gib, total: tib, system: true}, {name: "D", free: 120 * gib, total: tib}, {name: "E", free: 200 * gib, total: tib}, {name: "F", free: 300 * gib, total: tib}},
			vmOn: "D", want: []string{"F", "E", "C"},
		},
		{
			name: "only the system volume fits",
			vols: []fakeStagingVolume{{name: "C", free: 900 * gib, total: tib, system: true}, {name: "D", free: 50 * gib, total: tib}},
			want: []string{"C"},
		},
		{
			name: "the system volume is last even when it holds the VM",
			vols: []fakeStagingVolume{{name: "C", free: 900 * gib, total: tib, system: true}, {name: "D", free: 900 * gib, total: tib}},
			vmOn: "C", want: []string{"D", "C"},
		},
		{
			// 160 GiB free holds 40 GiB + 102.4 GiB (10%) on a data volume but
			// not 40 GiB + 153.6 GiB (15%) on the system volume.
			name: "the system volume keeps its larger percentage headroom",
			vols: []fakeStagingVolume{{name: "C", free: 160 * gib, total: tib, system: true}, {name: "D", free: 160 * gib, total: tib}},
			want: []string{"D"},
		},
		{
			name: "nothing fits",
			vols: []fakeStagingVolume{{name: "C", free: 100 * gib, total: tib, system: true}, {name: "D", free: 100 * gib, total: tib}},
			want: []string{},
		},
		{
			name: "an unreadable volume never qualifies",
			vols: []fakeStagingVolume{{name: "C", free: 900 * gib, total: tib, system: true}, {name: "D", unread: true}},
			vmOn: "D", want: []string{"C"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := stubStagingHost(t, tc.vols...)
			need := hypervStagingNeed{Operation: "the Hyper-V export of VM \"x\"", What: "VM export", Bytes: 40 * gib}
			if tc.vmOn != "" {
				need.PreferredPaths = []string{filepath.Join(h.root(tc.vmOn), "Hyper-V", "x.vhdx")}
			}
			cands, err := evaluateHypervStagingCandidates(need)
			if err != nil {
				t.Fatalf("evaluate: %v", err)
			}
			got := candidateRoots(rankHypervStagingCandidates(cands))
			if strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("ranked %v, want %v", got, tc.want)
			}
		})
	}
}

func TestChooseDefaultHypervStaging_PicksTheFirstRanked(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 200 * gib, system: true},
		fakeStagingVolume{name: "D", free: 500 * gib, total: 1000 * gib})
	choice, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: "op", What: "VM export", Bytes: 40 * gib})
	if err != nil {
		t.Fatalf("choose: %v", err)
	}
	if choice.Base != h.stagingDir("D") || choice.Source != hypervStagingSourceDefault || len(choice.Warnings) != 0 {
		t.Fatalf("choice = %+v, want D's staging dir from the default source with no warning", choice)
	}
}

func TestChooseDefaultHypervStaging_RefusesListingEveryShortfall(t *testing.T) {
	// C: 40 GiB + 20 GiB system headroom against 30 GiB free = 30 GiB short.
	// D: 40 GiB + 10 GiB headroom against 45 GiB free = 5 GiB short.
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 100 * gib, system: true},
		fakeStagingVolume{name: "D", free: 45 * gib, total: 100 * gib},
		fakeStagingVolume{name: "E", unread: true})
	_, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: `the Hyper-V export of VM "Accounting VM"`, What: "VM export", Bytes: 40 * gib})
	if err == nil {
		t.Fatal("want a refusal")
	}
	msg := err.Error()
	for _, want := range []string{
		"staging_volume_low: no volume on this host can stage the Hyper-V export of VM \"Accounting VM\" (about 40.0 GiB): ",
		h.root("C") + " needs 30.0 GiB more",
		h.root("D") + " needs 5.0 GiB more",
		h.root("E") + " free space cannot be read",
		". Free up space on one of them, or set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on a volume with more room",
	} {
		if !strings.Contains(msg, want) {
			t.Fatalf("refusal %q does not contain %q", msg, want)
		}
	}
	if !strings.HasPrefix(msg, hypervStagingLowToken+": ") || strings.Contains(msg, "\n") {
		t.Fatalf("refusal %q must start with the token and stay on one line", msg)
	}
}

func TestChooseDefaultHypervStaging_UnknownSizeNeverPicksSystemVolume(t *testing.T) {
	sizeErr := errors.New("Get-VHD failed")
	t.Run("a data volume is picked with a warning", func(t *testing.T) {
		h := stubStagingHost(t,
			fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
			fakeStagingVolume{name: "D", free: 50 * gib, total: 1000 * gib},
			fakeStagingVolume{name: "E", free: 40 * gib, total: 1000 * gib})
		choice, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: "op", What: "VM export", BytesErr: sizeErr})
		if err != nil {
			t.Fatalf("choose: %v", err)
		}
		if choice.Base != h.stagingDir("D") {
			t.Fatalf("chose %q, want D (the data volume with most free)", choice.Base)
		}
		want := "staging location chosen without a size estimate (Get-VHD failed): " + h.stagingDir("D")
		if len(choice.Warnings) != 1 || choice.Warnings[0] != want {
			t.Fatalf("warnings = %q, want [%q]", choice.Warnings, want)
		}
	})
	t.Run("the VM's own data volume is preferred", func(t *testing.T) {
		h := stubStagingHost(t,
			fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
			fakeStagingVolume{name: "D", free: 50 * gib, total: 1000 * gib},
			fakeStagingVolume{name: "E", free: 40 * gib, total: 1000 * gib})
		choice, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: "op", What: "VM export", BytesErr: sizeErr,
			PreferredPaths: []string{filepath.Join(h.root("E"), "vm.vhdx")}})
		if err != nil || choice.Base != h.stagingDir("E") {
			t.Fatalf("choice = %+v, %v; want E", choice, err)
		}
	})
	t.Run("only the system volume: refused", func(t *testing.T) {
		stubStagingHost(t, fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true})
		_, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: "op", What: "VM export", BytesErr: sizeErr})
		// W01's own refusal, naming the system volume.
		want := hypervStagingLowToken + ": refusing op: its size cannot be read (Get-VHD failed) and staging is on the system volume "
		if err == nil || !strings.HasPrefix(err.Error(), want) {
			t.Fatalf("err = %v, want it to start with %q", err, want)
		}
	})
}

func TestChooseDefaultHypervStaging_SkipsNonFixedDrives(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 200 * gib, total: 1000 * gib},
		fakeStagingVolume{name: "E", free: 5000 * gib, total: 6000 * gib, notFixed: true})
	for _, need := range []hypervStagingNeed{
		{Operation: "op", What: "VM export", Bytes: 40 * gib},
		{Operation: "op", What: "VM export", BytesErr: errors.New("unknown")},
		{Operation: "op", What: "VM export", Bytes: 40 * gib, PreferredPaths: []string{filepath.Join(h.root("E"), "vm.vhdx")}},
	} {
		choice, err := chooseDefaultHypervStaging(need)
		if err != nil {
			t.Fatalf("choose: %v", err)
		}
		if choice.Base != h.stagingDir("D") {
			t.Fatalf("chose %q, want D (E is not a fixed drive)", choice.Base)
		}
	}
}

func TestChooseDefaultHypervStaging_RestoreCountsTheImportCopyOnSharedVolume(t *testing.T) {
	// The import destination is on D (headroom 20 GiB on a 200 GiB volume).
	// D's 90 GiB free holds one 40 GiB copy plus headroom but not two; E holds
	// one, with less free than D.
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 30 * gib, total: 200 * gib, system: true},
		fakeStagingVolume{name: "D", free: 90 * gib, total: 200 * gib},
		fakeStagingVolume{name: "E", free: 70 * gib, total: 200 * gib})
	need := hypervStagingNeed{Operation: "op", What: "download", Bytes: 40 * gib, Extra: []hypervSpaceNeed{{
		dir: filepath.Join(h.root("D"), "Hyper-V", "Virtual Hard Disks"), bytes: 40 * gib, what: "40.0 GiB Import-VM copy",
	}}}
	choice, err := chooseDefaultHypervStaging(need)
	if err != nil {
		t.Fatalf("choose: %v", err)
	}
	if choice.Base != h.stagingDir("E") {
		t.Fatalf("chose %q, want E (D cannot hold both copies)", choice.Base)
	}
}

func TestChooseDefaultHypervStaging_RestoreRefusesWhenTheImportVolumeIsTooSmall(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 30 * gib, total: 200 * gib})
	importDir := filepath.Join(h.root("D"), "Hyper-V")
	_, err := chooseDefaultHypervStaging(hypervStagingNeed{Operation: "op", What: "download", Bytes: 40 * gib,
		Extra: []hypervSpaceNeed{{dir: importDir, bytes: 40 * gib, what: "40.0 GiB Import-VM copy"}}})
	if err == nil || !strings.Contains(err.Error(), importDir) || !strings.HasPrefix(err.Error(), hypervStagingLowToken+": not enough free space") {
		t.Fatalf("err = %v, want W01's shortfall refusal naming the import destination", err)
	}
}

// The VM's own volume is preferred only when it is a data volume: staging on
// the system drive is the last resort even when the VM's disks live there
// (lab, nested Hyper-V host: a VM on C: staged on C: though a data volume
// had room).
func TestHypervStagingTier_SystemVolumeIsLastEvenWhenItHoldsTheVM(t *testing.T) {
	vmOnSystem := hypervStagingCandidate{Root: `C:\`, System: true, Preferred: true}
	data := hypervStagingCandidate{Root: `D:\`}
	vmOnData := hypervStagingCandidate{Root: `E:\`, Preferred: true}
	if hypervStagingTier(vmOnData) >= hypervStagingTier(data) || hypervStagingTier(data) >= hypervStagingTier(vmOnSystem) {
		t.Fatalf("tiers: VM's data volume %d, other data volume %d, system volume holding the VM %d; want strictly increasing",
			hypervStagingTier(vmOnData), hypervStagingTier(data), hypervStagingTier(vmOnSystem))
	}
}
