package patching

import (
	"errors"
	"reflect"
	"testing"
)

func TestMatchUninstallEntriesByNameInBothViews(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{
		{DisplayName: "7-Zip 24.09 (x64)", KeyName: "7-Zip", View: "64"},
		{DisplayName: "  7-zip 24.09 (X64) ", KeyName: "{23170F69-40C1-2702-2409-000001000000}", View: "32"},
		{DisplayName: "7-Zip 24.09 (x64) Helper", KeyName: "7-Zip-helper", View: "64"},
		{DisplayName: "Notepad++ (64-bit x64)", KeyName: "Notepad++", View: "64"},
	}, nil)

	got, err := matchUninstallEntries("7-Zip 24.09 (x64)")
	if err != nil {
		t.Fatal(err)
	}
	want := []RegistryRef{
		{View: "64", KeyName: "7-Zip", DisplayName: "7-Zip 24.09 (x64)"},
		{View: "32", KeyName: "{23170F69-40C1-2702-2409-000001000000}", DisplayName: "7-zip 24.09 (X64)"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestMatchUninstallEntriesEmptyNameMatchesNothing(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "x", KeyName: "x", View: "64"}}, nil)
	got, err := matchUninstallEntries("   ")
	if err != nil || len(got) != 0 {
		t.Fatalf("got %+v, %v", got, err)
	}
}

func TestMatchUninstallEntriesReadErrorPropagates(t *testing.T) {
	boom := errors.New("access denied")
	stubUninstallEntries(t, nil, boom)
	if _, err := matchUninstallEntries("7-Zip"); !errors.Is(err, boom) {
		t.Fatalf("err = %v", err)
	}
}

var zipRef = RegistryRef{View: "64", KeyName: "7-Zip", DisplayName: "7-Zip 24.09 (x64)"}

func TestRegistryRefsGoneFalseWhileKeyRemains(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "7-Zip 24.09 (x64)", KeyName: "7-Zip", View: "64"}}, nil)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if err != nil || gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

// The key was renamed or reinstalled under a new name but an entry with the
// same DisplayName is still there: the app is not gone.
func TestRegistryRefsGoneFalseWhenSameNameUnderNewKey(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "7-zip 24.09 (x64)", KeyName: "{NEW-GUID}", View: "32"}}, nil)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if err != nil || gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

// The same key name in the OTHER view still counts as the key remaining only
// when it is the recorded view; a same-named key in the other view with a
// different DisplayName is someone else's.
func TestRegistryRefsGoneMatchesKeyByView(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "Other App", KeyName: "7-Zip", View: "32"}}, nil)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if err != nil || !gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

func TestRegistryRefsGoneTrueWhenNeither(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "Notepad++ (64-bit x64)", KeyName: "Notepad++", View: "64"}}, nil)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if err != nil || !gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

func TestRegistryRefsGoneReadErrorIsNotGone(t *testing.T) {
	boom := errors.New("access denied")
	stubUninstallEntries(t, nil, boom)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if !errors.Is(err, boom) || gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

// With nothing recorded there is nothing to corroborate a negative with.
func TestRegistryRefsGoneFalseWithoutRefs(t *testing.T) {
	stubUninstallEntries(t, nil, nil)
	gone, err := registryRefsGone(nil)
	if err != nil || gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
}

// A recorded key whose DisplayName can no longer be read is still there.
func TestRegistryRefsGoneFalseWhenKeyRemainsWithoutDisplayName(t *testing.T) {
	stubUninstallEntries(t, []uninstallEntry{{DisplayName: "", KeyName: "7-Zip", View: "64"}}, nil)
	gone, err := registryRefsGone([]RegistryRef{zipRef})
	if err != nil || gone {
		t.Fatalf("gone = %v, err = %v", gone, err)
	}
	if refs, _ := matchUninstallEntries(""); len(refs) != 0 {
		t.Fatalf("an empty name matched: %+v", refs)
	}
}
