package backup

import (
	"maps"
	"testing"
)

func TestAutoSliceVault(t *testing.T) {
	s := newSeriesServer(t, 1)
	s.autoEnabled = true
	series := s.next.SeriesID
	autoTrial(t, s)
	original := s.base
	vm, vault := newVaultTestManager(t, s.store, 1)
	if _, err := vm.SyncAfterBackup(original); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"f000": "x", "one": "1", "two": "2", "three": "3", "four": "4"}
	for k, v := range want {
		if k != "f000" {
			settledFile(t, s.root, k, v)
		}
	}
	for range 3 {
		cp := s.slice(t, 1, "", "objects")
		if cp.CoverageKind != checkpointKind {
			t.Fatal(cp.CoverageKind)
		}
		if result, err := vm.SyncAfterBackup(cp.ID); err == nil || result != nil {
			t.Errorf("copied part %d", cp.Coverage.Ordinal)
		}
		if vaultHas(t, vault, s.att.ManifestKey) || !vaultHas(t, vault, attestationOfStored(t, s.store, original).ManifestKey) {
			t.Fatal("part displaced complete copy")
		}
		s.next.AutoSlice, s.next.SeriesID = false, series
	}
	final := s.slice(t, 100, "", "")
	if final.CoverageKind != selectionComplete || len(referencedKeys(final)) != 4 {
		t.Fatalf("closing snapshot %+v", final)
	}
	if _, err := vm.SyncAfterBackup(final.ID); err != nil {
		t.Fatal(err)
	}
	if got := restoreVaultSnapshot(t, vault, final.ID); !maps.Equal(got, want) {
		t.Fatalf("vault restore %v", got)
	}
}

func TestAutoSliceVaultFirstBackup(t *testing.T) {
	s := newSeriesServer(t, 3)
	s.autoEnabled = true
	vm, vault := newVaultTestManager(t, s.store, 1)
	for range 2 {
		cp := s.slice(t, 1, "", "objects")
		if _, err := vm.SyncAfterBackup(cp.ID); err != nil || !vaultHas(t, vault, s.att.ManifestKey) {
			t.Fatalf("first backup part %d: %v", cp.Coverage.Ordinal, err)
		}
	}
}
