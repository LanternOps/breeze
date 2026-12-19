package backup

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// sdTestFile is one file this helper uploads, with the SD-relevant fields a
// test needs to set explicitly (setupRestoreTestSnapshot in restore_test.go
// hardcodes SourcePath = "/original/<name>" and never sets SDIndex, so it
// can't be reused as-is here).
type sdTestFile struct {
	name       string
	content    string
	sourcePath string // defaults to "/original/<name>" when empty, matching setupRestoreTestSnapshot
	sdIndex    int
}

// setupRestoreTestSnapshotWithSD is setupRestoreTestSnapshot (restore_test.go:42)
// generalized to also stamp Snapshot.SecurityDescriptors and each file's
// SDIndex, since that helper's fixed SnapshotFile shape has no room for
// either.
func setupRestoreTestSnapshotWithSD(t *testing.T, files []sdTestFile, secDescs []string) (*providers.LocalProvider, string) {
	t.Helper()
	return setupRestoreTestSnapshotWithSDEntries(t, files, nil, secDescs)
}

// setupRestoreTestSnapshotWithSDEntries additionally appends extra
// content-less manifest entries (directories, symlinks) verbatim.
func setupRestoreTestSnapshotWithSDEntries(t *testing.T, files []sdTestFile, extra []SnapshotFile, secDescs []string) (*providers.LocalProvider, string) {
	t.Helper()

	baseDir := t.TempDir()
	provider := privateTestLocalProvider(t, baseDir)

	snapshotID := "test-snap-sd-001"
	prefix := filepath.Join("snapshots", snapshotID)

	var snapshotFiles []SnapshotFile
	for _, f := range files {
		srcDir := t.TempDir()
		srcPath := filepath.Join(srcDir, f.name)
		if err := os.MkdirAll(filepath.Dir(srcPath), 0o755); err != nil {
			t.Fatalf("create src dir: %v", err)
		}
		if err := os.WriteFile(srcPath, []byte(f.content), 0o644); err != nil {
			t.Fatalf("write src file: %v", err)
		}

		backupPath := filepath.Join(prefix, "files", f.name+".gz")
		if err := provider.Upload(srcPath, backupPath); err != nil {
			t.Fatalf("upload %s: %v", f.name, err)
		}

		sourcePath := f.sourcePath
		if sourcePath == "" {
			sourcePath = filepath.Join("/original", f.name)
		}
		snapshotFiles = append(snapshotFiles, SnapshotFile{
			SourcePath: sourcePath,
			BackupPath: filepath.ToSlash(backupPath),
			Size:       int64(len(f.content)),
			ModTime:    time.Now().UTC(),
			SDIndex:    f.sdIndex,
		})
	}
	snapshotFiles = append(snapshotFiles, extra...)

	snapshot := Snapshot{
		ID:                  snapshotID,
		Timestamp:           time.Now().UTC(),
		Files:               snapshotFiles,
		Size:                totalSize(snapshotFiles),
		SecurityDescriptors: secDescs,
	}
	if len(extra) > 0 {
		snapshot.FormatVersion = manifestFormatFidelity
	}
	manifestData, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	manifestTmp := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(manifestTmp, manifestData, 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	manifestKey := filepath.Join(prefix, "manifest.json")
	if err := provider.Upload(manifestTmp, manifestKey); err != nil {
		t.Fatalf("upload manifest: %v", err)
	}
	return provider, snapshotID
}

func TestDecodeSecurityDescriptors_CorruptEntryWarnsAndDegradesGracefully(t *testing.T) {
	table, warnings := decodeSecurityDescriptors([]string{"AQIDBA==", "not-valid-base64!!"})
	if len(table) != 2 {
		t.Fatalf("table = %d entries, want 2", len(table))
	}
	if table[0] == nil {
		t.Error("table[0] should have decoded")
	}
	if table[1] != nil {
		t.Error("table[1] should be nil after a decode error")
	}
	if len(warnings) != 1 {
		t.Fatalf("warnings = %v, want exactly 1", warnings)
	}
}

// TestDecodeSecurityDescriptors_ZeroLengthIsCorrupt: a slot that decodes to
// zero bytes is a corrupt slot (warned), not a silent no-op.
func TestDecodeSecurityDescriptors_ZeroLengthIsCorrupt(t *testing.T) {
	table, warnings := decodeSecurityDescriptors([]string{"", "AQ=="})
	if len(table) != 2 || table[0] != nil || string(table[1]) != "\x01" {
		t.Fatalf("table = %v, want [nil [1]]", table)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], "entry 1 is corrupt") {
		t.Fatalf("warnings = %v, want exactly one for entry 1", warnings)
	}
}

func TestSDBytesAt(t *testing.T) {
	table := [][]byte{{1}, {2}, {3}}
	if got := sdBytesAt(table, 0); got != nil {
		t.Errorf("index 0 = %v, want nil", got)
	}
	if got := sdBytesAt(table, 2); string(got) != "\x02" {
		t.Errorf("index 2 = %v, want [2]", got)
	}
	if got := sdBytesAt(table, 4); got != nil {
		t.Errorf("index 4 (out of range) = %v, want nil", got)
	}
	if got := sdBytesAt(table, -1); got != nil {
		t.Errorf("index -1 = %v, want nil", got)
	}
}

func sdWarnings(warnings []string) []string {
	var out []string
	for _, w := range warnings {
		if strings.Contains(w, "security descriptor") || strings.Contains(w, "inherited permissions from the restore folder") {
			out = append(out, w)
		}
	}
	return out
}

// TestRestoreSecurity_DisabledIgnoresTableEntirely: off Windows the table is
// never decoded (a corrupt slot raises nothing) and no entry resolves (R37).
func TestRestoreSecurity_DisabledIgnoresTableEntirely(t *testing.T) {
	entries := []SnapshotFile{{SourcePath: "/a", SDIndex: 1}, {SourcePath: "/b", SDIndex: 7}, {SourcePath: "/c"}}
	rs, warnings := newRestoreSecurity([]string{"AQIDBA==", "not-base64!!"}, false)
	if len(warnings) != 0 {
		t.Errorf("warnings = %v, want none when disabled", warnings)
	}
	if rs.active() {
		t.Error("active() = true when disabled")
	}
	for _, e := range entries {
		if sd := rs.entryPlan(e).applier; sd != nil {
			t.Errorf("entryPlan(%s) = %v, want nil when disabled", e.SourcePath, sd)
		}
	}
	if got := rs.finish(); len(got) != 0 {
		t.Errorf("finish() = %v, want none when disabled", got)
	}
}

// TestRestoreSecurity_NoTableNoWarnings: a manifest without a table (every
// pre-W06 manifest) restores exactly as today — no lookups, no warnings.
func TestRestoreSecurity_NoTableNoWarnings(t *testing.T) {
	entries := []SnapshotFile{{SourcePath: "/a"}, {SourcePath: "/b", Kind: KindDir}}
	rs, warnings := newRestoreSecurity(nil, true)
	if len(warnings) != 0 || rs.active() {
		t.Fatalf("warnings = %v active = %v, want none/false", warnings, rs.active())
	}
	for _, e := range entries {
		if rs.entryPlan(e).applier != nil {
			t.Errorf("entryPlan(%s) non-nil without a table", e.SourcePath)
		}
	}
	if got := rs.finish(); len(got) != 0 {
		t.Errorf("finish() = %v, want none without a table", got)
	}
}

// TestRestoreSecurity_MissingAndTruncated covers rulings 3 and 4: SDIndex 0
// in a manifest that HAS a table is counted into ONE aggregate warning; an
// index past the table's end takes a restrictive
// descriptor, and is NOT counted again in the aggregate; a symlink never
// takes a descriptor and is never counted.
func TestRestoreSecurity_MissingAndTruncated(t *testing.T) {
	entries := []SnapshotFile{
		{SourcePath: "/has", SDIndex: 2},
		{SourcePath: "/zero1"},
		{SourcePath: "/zero2", Kind: KindDir},
		{SourcePath: "/past1", SDIndex: 3},
		{SourcePath: "/past2", SDIndex: 9},
		{SourcePath: "/link", Kind: KindSymlink, SDIndex: 1},
		{SourcePath: "/linkzero", Kind: KindSymlink},
	}
	recordingSecurityApplier(t, func() sdApplyCall { return sdApplyCall{} })
	rs, warnings := newRestoreSecurity([]string{"AQ==", "Ag=="}, true)
	if !rs.active() || len(warnings) != 0 {
		t.Fatalf("active %v warnings %v", rs.active(), warnings)
	}
	for _, e := range entries {
		plan := rs.entryPlan(e)
		switch e.SourcePath {
		case "/has":
			if plan.applier == nil || plan.applier.Required {
				t.Fatal(plan)
			}
		case "/past1", "/past2":
			if plan.verdict != sdQuarantine || plan.applier == nil || !plan.applier.Required {
				t.Fatal(plan)
			}
		default:
			if plan.applier != nil {
				t.Fatal(plan)
			}
			rs.record(&RestoreResult{}, e.SourcePath, plan)
		}
	}
	fin := rs.finish()
	if len(fin) != 1 {
		t.Fatalf("finish() = %v, want exactly one aggregate warning", fin)
	}
	// The 2 out-of-range entries are counted ONCE, in the truncation warning
	// during replay — never again in the missing-SD aggregate.
	if !strings.HasPrefix(fin[0], "2 items inherited permissions from the restore folder because the backup did not contain permission details") {
		t.Errorf("aggregate warning = %q, want 2 entries (the SDIndex-0 ones; truncated entries and symlinks excluded)", fin[0])
	}
}

type sdApplyCall struct {
	sd string
	// filesPresent is how many of the test's content files were published
	// under their final names (with their final content) at this apply.
	filesPresent int
	// dirsPresent is how many of the test's directory entries existed.
	dirsPresent int
	// tempPresent is how many .breeze-restore-* temporaries existed anywhere
	// under the target — the pinned temporary a file's descriptor must be
	// applied to before publication.
	tempPresent int
}

// recordingSecurityApplier swaps restoreSecurityApplier for one whose hook
// records each apply (and the tree's state at that moment) instead of
// touching the handle. Descriptors named "sd-INVALID" are refused at build
// time; "sd-FAIL" fail at apply time.
func recordingSecurityApplier(t *testing.T, snapshot func() sdApplyCall) *[]sdApplyCall {
	t.Helper()
	var calls []sdApplyCall
	orig := restoreSecurityApplier
	t.Cleanup(func() { restoreSecurityApplier = orig })
	// The fake descriptors name no principals, so the trustee decision
	// (restore_sd_quarantine_test.go covers it) applies them as captured.
	origPlatform := restoreSDPlatform
	t.Cleanup(func() { restoreSDPlatform = origPlatform })
	restoreSDPlatform.principals = func([]byte) (sdPrincipals, error) { return sdPrincipals{}, nil }
	restoreSDPlatform.domains = func() (knownDomains, []string) { return knownDomains{}, nil }
	record := func(name string) *securefs.SecurityApplier {
		return &securefs.SecurityApplier{Apply: func(uintptr) error {
			c := snapshot()
			c.sd = name
			calls = append(calls, c)
			if name == "sd-FAIL" {
				return errors.New("injected apply failure")
			}
			return nil
		}}
	}
	// An unusable descriptor is replaced by the restrictive one, recorded
	// as "quarantine".
	restoreSDPlatform.quarantine = func() (*securefs.SecurityApplier, error) { return record("quarantine"), nil }
	restoreSecurityApplier = func(sd []byte) (*securefs.SecurityApplier, error) {
		if string(sd) == "sd-INVALID" {
			return nil, errors.New("injected invalid descriptor")
		}
		return record(string(sd)), nil
	}
	return &calls
}

// TestRestore_SDWiring drives the real RestoreFromSnapshotContext with the
// Windows gate forced on and the securefs hook swapped for a recorder, so
// the wiring is proven on every host (the Windows-tagged tests prove the
// real apply). Asserts: each file's own slot is applied to the pinned
// temporary BEFORE publication (its final name does not exist yet);
// directories are applied through securefs's pinned walk in a post-pass
// after EVERY entry is in place, deepest first; SDIndex-0 entries collapse
// into one aggregate warning; an apply failure of the captured descriptor is
// a warning and the file still counts restored (R39); an invalid descriptor
// is replaced by the restrictive one and the entry listed as quarantined;
// symlinks get nothing.
func TestRestore_SDWiring(t *testing.T) {
	enc := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	files := []sdTestFile{
		{name: "f1.txt", content: "one", sourcePath: "/original/top/f1.txt", sdIndex: 1},
		{name: "f2.txt", content: "two", sourcePath: "/original/top/sub/f2.txt", sdIndex: 2},
		{name: "f3.txt", content: "three", sourcePath: "/original/top/sub/f3.txt"}, // SDIndex 0
		{name: "f4.txt", content: "four", sourcePath: "/original/top/f4.txt", sdIndex: 3},
		{name: "f5.txt", content: "five", sourcePath: "/original/top/f5.txt", sdIndex: 6},
	}
	extra := []SnapshotFile{
		{SourcePath: "/original/top", Kind: KindDir, ModeBits: uint32(os.ModeDir | 0o755), SDIndex: 4},
		{SourcePath: "/original/top/sub", Kind: KindDir, ModeBits: uint32(os.ModeDir | 0o755), SDIndex: 5},
		{SourcePath: "/original/top/empty", Kind: KindDir, ModeBits: uint32(os.ModeDir | 0o755)}, // SDIndex 0
	}
	provider, snapshotID := setupRestoreTestSnapshotWithSDEntries(t, files, extra,
		[]string{enc("sd-f1"), enc("sd-f2"), enc("sd-FAIL"), enc("sd-top"), enc("sd-sub"), enc("sd-INVALID")})
	target := t.TempDir()

	finalPath := func(p string) string {
		r, err := restoreRelativePath(p)
		if err != nil {
			t.Fatalf("restoreRelativePath(%q): %v", p, err)
		}
		return filepath.Join(target, r)
	}
	calls := recordingSecurityApplier(t, func() sdApplyCall {
		var c sdApplyCall
		for _, f := range files {
			if b, err := os.ReadFile(finalPath(f.sourcePath)); err == nil && string(b) == f.content {
				c.filesPresent++
			}
		}
		for _, d := range extra {
			if info, err := os.Stat(finalPath(d.SourcePath)); err == nil && info.IsDir() {
				c.dirsPresent++
			}
		}
		_ = filepath.WalkDir(target, func(_ string, d os.DirEntry, err error) error {
			if err == nil && strings.HasPrefix(d.Name(), ".breeze-restore-") {
				c.tempPresent++
			}
			return nil
		})
		return c
	})
	origEnabled := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = origEnabled })
	restoreAppliesSecurityDescriptors = true

	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: snapshotID, TargetPath: target}, nil)
	if err != nil {
		t.Fatalf("RestoreFromSnapshot: %v", err)
	}
	if result.FilesRestored != len(files)+len(extra) || result.FilesFailed != 0 {
		t.Fatalf("result = %+v, want %d restored, 0 failed (SD failures are warnings)", result, len(files)+len(extra))
	}

	// Files in manifest order, each BEFORE its own publication: the i-th
	// file's apply sees exactly the i files published before it, plus its
	// own pinned temporary. Then directories, deepest first, with every
	// entry in place and no temporary left.
	want := []struct {
		sd           string
		filesPresent int
		isDir        bool
	}{
		{"sd-f1", 0, false},
		{"sd-f2", 1, false},
		{"sd-FAIL", 3, false},    // f3 (SDIndex 0) published in between
		{"quarantine", 4, false}, // f5's descriptor does not validate
		{"sd-sub", len(files), true},
		{"sd-top", len(files), true},
	}
	if len(*calls) != len(want) {
		t.Fatalf("applies = %+v, want %d", *calls, len(want))
	}
	for i, w := range want {
		c := (*calls)[i]
		if c.sd != w.sd {
			t.Errorf("apply %d = %q, want %q", i, c.sd, w.sd)
		}
		if c.filesPresent != w.filesPresent {
			t.Errorf("apply %d (%s) saw %d files published, want %d", i, c.sd, c.filesPresent, w.filesPresent)
		}
		if w.isDir {
			if c.dirsPresent != len(extra) || c.tempPresent != 0 {
				t.Errorf("dir apply %s ran with %d/%d dirs and %d temporaries — the post-pass must run after every entry is placed", c.sd, c.dirsPresent, len(extra), c.tempPresent)
			}
		} else if c.tempPresent != 1 {
			t.Errorf("file apply %s saw %d pinned temporaries, want 1 — the descriptor must go on the temporary before publication", c.sd, c.tempPresent)
		}
	}

	var invalidWarn, aggWarn int
	for _, w := range sdWarnings(result.Warnings) {
		switch {
		case strings.HasPrefix(w, "1 entries were restored with a restrictive access list") && strings.Contains(w, "f5.txt") && strings.Contains(w, "injected invalid descriptor"):
			invalidWarn++
		case strings.HasPrefix(w, "3 items inherited permissions from the restore folder") && strings.Contains(w, "2 missing") && strings.Contains(w, "1 could not be applied"):
			aggWarn++
		default:
			t.Errorf("unexpected security-descriptor warning %q", w)
		}
	}
	if invalidWarn != 1 || aggWarn != 1 {
		t.Errorf("SD warnings = %v, want one quarantine (f5) and one aggregate (2 missing, f4 failed)", sdWarnings(result.Warnings))
	}
	if result.SecurityDescriptorQuarantined != 1 || len(result.SecurityDescriptorQuarantinedPaths) != 1 || result.SecurityDescriptorQuarantinedPaths[0] != "/original/top/f5.txt" {
		t.Errorf("quarantined = %d %v, want f5 only", result.SecurityDescriptorQuarantined, result.SecurityDescriptorQuarantinedPaths)
	}
	for _, f := range files {
		if b, err := os.ReadFile(finalPath(f.sourcePath)); err != nil || string(b) != f.content {
			t.Errorf("%s not restored: %q, %v", f.sourcePath, b, err)
		}
	}
}

// TestRestore_SDWiring_NoTableNoApply: a manifest without a table restores
// as today even with the Windows gate on — no apply calls, no warnings.
func TestRestore_SDWiring_NoTableNoApply(t *testing.T) {
	provider, snapshotID := setupRestoreTestSnapshotWithSD(t,
		[]sdTestFile{{name: "a.txt", content: "a"}, {name: "b.txt", content: "b"}}, nil)
	origEnabled, origApplier := restoreAppliesSecurityDescriptors, restoreSecurityApplier
	t.Cleanup(func() { restoreAppliesSecurityDescriptors, restoreSecurityApplier = origEnabled, origApplier })
	restoreAppliesSecurityDescriptors = true
	calls := 0
	restoreSecurityApplier = func([]byte) (*securefs.SecurityApplier, error) { calls++; return nil, nil }

	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: snapshotID, TargetPath: t.TempDir()}, nil)
	if err != nil {
		t.Fatalf("RestoreFromSnapshot: %v", err)
	}
	if result.FilesRestored != 2 || result.FilesFailed != 0 {
		t.Fatalf("result = %+v, want 2 restored", result)
	}
	if calls != 0 {
		t.Errorf("applySecurity called %d times for a manifest without a table", calls)
	}
	if w := sdWarnings(result.Warnings); len(w) != 0 {
		t.Errorf("SD warnings %v for a manifest without a table", w)
	}
}

func TestRestore_PermissionFailuresSummarized(t *testing.T) {
	recordingSecurityApplier(t, func() sdApplyCall { return sdApplyCall{} })
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	provider, id := setupRestoreTestSnapshotWithSDEntries(t, []sdTestFile{
		{name: "first", content: "one", sdIndex: 1}, {name: "second", content: "two", sdIndex: 1},
	}, []SnapshotFile{{SourcePath: "/original", Kind: KindDir, SDIndex: 1}}, []string{base64.StdEncoding.EncodeToString([]byte("sd-FAIL"))})
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir()}, nil)
	if err != nil || result.FilesRestored != 3 || result.FilesFailed != 0 {
		t.Fatalf("restore = %+v, %v", result, err)
	}
	if w := sdWarnings(result.Warnings); len(w) != 1 || !strings.Contains(w[0], "3 items inherited permissions from the restore folder") || !strings.Contains(w[0], "first: ") || !strings.Contains(w[0], "first: injected apply failure") {
		t.Fatalf("warnings = %v", result.Warnings)
	}
}

// Pin the fields consumed by format-3 agents independently of the current
// Snapshot type so a rename or change to the index base breaks this test.
func TestRestore_LegacyDescriptorReader(t *testing.T) {
	m := NewBackupManager(BackupConfig{CaptureSecurityDescriptors: true})
	m.readSecurity = func(name string) ([]byte, error) { return []byte(name), nil }
	table := newFileSDTable()
	report := &permissionReport{}
	captured := m.capturePermission("captured", table, report)
	table.rawBytes = maxSDBytes
	overflow := m.capturePermission("extra", table, report)
	files := []backupFile{
		{sourcePath: "folder", snapshotPath: "folder", kind: KindDir, sd: captured},
		{sourcePath: writeTempFile(t, "a"), snapshotPath: "folder/file", size: 1, sd: captured},
		{sourcePath: writeTempFile(t, "b"), snapshotPath: "folder/older", size: 1},
		{sourcePath: writeTempFile(t, "c"), snapshotPath: "folder/extra", size: 1, sd: overflow},
	}
	provider := newMockProvider()
	s, err := createSnapshotWithProgress(t.Context(), provider, files, nil, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	data := provider.files["snapshots/"+s.ID+"/"+snapshotManifestKey]
	var legacy struct {
		FormatVersion       int      `json:"formatVersion"`
		SecurityDescriptors []string `json:"securityDescriptors"`
		Files               []struct {
			Kind       string `json:"kind"`
			SDIndex    int    `json:"sdIndex"`
			BackupPath string `json:"backupPath"`
		} `json:"files"`
	}
	if err := json.Unmarshal(data, &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.FormatVersion != 3 || len(legacy.Files) != 4 || legacy.Files[0].Kind != "dir" || legacy.Files[1].BackupPath == "" || legacy.Files[2].SDIndex != 0 {
		t.Fatalf("legacy manifest %+v", legacy)
	}
	if legacy.Files[3].SDIndex != -1 {
		t.Fatal(legacy.Files)
	}
	missing := 0
	for _, entry := range legacy.Files {
		// Previous entryPlan treated all nonpositive indexes as missing.
		if entry.SDIndex <= 0 {
			missing++
			continue
		}
		if entry.SDIndex != 1 || len(legacy.SecurityDescriptors) != 1 || legacy.SecurityDescriptors[entry.SDIndex-1] != base64.StdEncoding.EncodeToString([]byte("captured")) {
			t.Fatalf("legacy descriptor for %+v in %v", entry, legacy.SecurityDescriptors)
		}
	}
	if missing != 2 {
		t.Fatal(missing)
	}
}

func TestRestoreMissingPermissionsCountOnlyInstalledFiles(t *testing.T) {
	rs, w := newRestoreSecurity([]string{"YQ=="}, true)
	if len(w) != 0 {
		t.Fatal(w)
	}
	_ = rs.entryPlan(SnapshotFile{SourcePath: "failed"})
	plan := rs.entryPlan(SnapshotFile{SourcePath: "installed"})
	rs.record(&RestoreResult{}, "installed", plan)
	if got := rs.finish(); len(got) != 1 || !strings.Contains(got[0], "1 item inherited permissions from the restore folder") {
		t.Fatal(got)
	}
}

func TestOverflowRestore(t *testing.T) {
	target := t.TempDir()
	child := filepath.Join(target, "original", "limited", "file")
	calls := recordingSecurityApplier(t, func() sdApplyCall {
		if _, err := os.Stat(child); !os.IsNotExist(err) {
			t.Error("child must not be published before restrictions")
		}
		return sdApplyCall{}
	})
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	provider, id := setupRestoreTestSnapshotWithSDEntries(t, []sdTestFile{{name: "file", sourcePath: "/original/limited/file", content: "one", sdIndex: -1}}, []SnapshotFile{{Kind: KindDir, SourcePath: "/original/limited", SDIndex: -1}}, nil)
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: target}, nil)
	if err != nil || result.FilesRestored != 2 || result.FilesFailed != 0 || result.SecurityDescriptorQuarantined != 2 || len(*calls) != 2 || (*calls)[0].sd != "quarantine" || (*calls)[1].sd != "quarantine" {
		t.Fatalf("%+v %v calls %v", result, err, *calls)
	}
	if data, err := os.ReadFile(child); err != nil || string(data) != "one" {
		t.Fatal(string(data), err)
	}
	if got := strings.Join(result.SecurityDescriptorQuarantinedPaths, ","); got != "/original/limited,/original/limited/file" {
		t.Fatal(got)
	}
	if got := strings.Join(result.Warnings, " "); !strings.Contains(got, "2 items") || !strings.Contains(got, "limit") || strings.Contains(got, "inherited") {
		t.Fatal(got)
	}
}

func TestRestoreQuarantineFullList(t *testing.T) {
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	recordingSecurityApplier(t, func() sdApplyCall { return sdApplyCall{} })
	dirs := make([]SnapshotFile, maxRestoreDetails+1)
	for i := range dirs {
		dirs[i] = SnapshotFile{Kind: KindDir, SourcePath: fmt.Sprintf("/original/d%d", i), SDIndex: -1}
	}
	provider, id := setupRestoreTestSnapshotWithSDEntries(t, nil, dirs, nil)
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir()}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.SecurityDescriptorQuarantined != len(dirs) || len(result.SecurityDescriptorQuarantinedPaths) != len(dirs) || result.SecurityDescriptorQuarantinedPathsOmitted != 0 {
		t.Fatal(result.SecurityDescriptorQuarantined, len(result.SecurityDescriptorQuarantinedPaths), result.SecurityDescriptorQuarantinedPathsOmitted)
	}
}

func TestRestoreQuarantineSample(t *testing.T) {
	rs := restoreSecurity{samplePaths: true}
	var result RestoreResult
	for i := range 3000 {
		rs.record(&result, fmt.Sprint(i), sdPlan{verdict: sdQuarantine})
	}
	paths := result.SecurityDescriptorQuarantinedPaths
	if result.SecurityDescriptorQuarantined != 3000 || result.SecurityDescriptorQuarantinedPathsOmitted != 1976 || len(paths) != 1024 || paths[0] != "0" || paths[1023] != "1023" {
		t.Fatal(result.SecurityDescriptorQuarantined, result.SecurityDescriptorQuarantinedPathsOmitted, len(paths))
	}
}

func TestDirectoryPermissionsAcrossBatches(t *testing.T) {
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	calls := recordingSecurityApplier(t, func() sdApplyCall { return sdApplyCall{} })
	dirs := make([]SnapshotFile, restoreBatch+4)
	for i := range dirs {
		dirs[i] = SnapshotFile{Kind: KindDir, SourcePath: fmt.Sprintf("/original/d%d", i), SDIndex: -1}
	}
	dirs[0].SDIndex = 1
	dirs[restoreBatch].SDIndex = 1
	dirs[1].SDIndex = 0
	provider, id := setupRestoreTestSnapshotWithSDEntries(t, nil, dirs, []string{base64.StdEncoding.EncodeToString([]byte("sd-FAIL"))})
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir(), SampleFailedFiles: true}, nil)
	if err != nil || result.FilesRestored != len(dirs) || len(*calls) != len(dirs)-1 || result.SecurityDescriptorQuarantined != restoreBatch+1 || len(result.SecurityDescriptorQuarantinedPaths) != 1024 || result.SecurityDescriptorQuarantinedPathsOmitted != 1 {
		t.Fatalf("result %+v err %v calls %d", result, err, len(*calls))
	}
	if got := strings.Join(result.Warnings, " "); !strings.Contains(got, "1 missing permission records, 2 could not be applied") || !strings.Contains(got, "1025 items") {
		t.Fatal(got)
	}
}

func TestDirectoryPermissionOpenError(t *testing.T) {
	var failure error
	err := securefs.ApplyDirSecurity(t.TempDir(), "absent", securefs.SecurityApplier{Failure: &failure, Apply: func(uintptr) error { t.Fatal("unexpected apply"); return nil }})
	if err == nil || failure != nil {
		t.Fatal(err, failure)
	}
}

func TestRestoreSecurity_TruncatedToEmpty(t *testing.T) {
	calls := recordingSecurityApplier(t, func() sdApplyCall { return sdApplyCall{} })
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	provider, id := setupRestoreTestSnapshotWithSD(t, []sdTestFile{{name: "missing", content: "data", sdIndex: 3}, {name: "second", content: "data", sdIndex: 9}}, nil)
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir()}, nil)
	if err != nil || result.SecurityDescriptorQuarantined != 2 || len(*calls) != 2 || (*calls)[0].sd != "quarantine" || !strings.Contains(strings.Join(result.Warnings, " "), "truncated: 2 entries reference slots up to 9") {
		t.Fatalf("%+v %v calls %v", result, err, *calls)
	}
}
