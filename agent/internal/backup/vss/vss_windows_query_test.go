//go:build windows

package vss

import (
	"errors"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// fakeSnapshotEnum stands in for IVssEnumObject::Next in the #12295 Query
// fallback: it yields objs in order, then reports end of enumeration.
type fakeSnapshotEnum struct {
	objs    []vssObjectProp
	nextErr error // returned by the Next call after objs run out, when set
	calls   int
	freed   []windows.GUID
}

func (f *fakeSnapshotEnum) next(obj *vssObjectProp) (bool, error) {
	f.calls++
	if len(f.objs) == 0 {
		if f.nextErr != nil {
			return false, f.nextErr
		}
		return false, nil
	}
	*obj = f.objs[0]
	f.objs = f.objs[1:]
	return true, nil
}

func (f *fakeSnapshotEnum) free(p *vssSnapshotProp) {
	f.freed = append(f.freed, p.SnapshotID)
}

func testGUID(b byte) windows.GUID {
	return windows.GUID{Data1: uint32(b), Data4: [8]byte{b}}
}

// snapObj builds a VSS_OBJECT_PROP for a snapshot. device may be nil (an
// all-zero SnapshotDeviceObject, the #12295 symptom).
func snapObj(id windows.GUID, device *uint16) vssObjectProp {
	return vssObjectProp{
		Type: vssObjectSnapshot,
		Snap: vssSnapshotProp{SnapshotID: id, SnapshotDeviceObject: uintptr(unsafe.Pointer(device))},
	}
}

// keepUTF16 holds every string utf16 hands out: vssSnapshotProp stores the
// device as a uintptr, which does not keep the Go allocation reachable.
var keepUTF16 []*uint16

func utf16(t *testing.T, s string) *uint16 {
	t.Helper()
	p, err := windows.UTF16PtrFromString(s)
	if err != nil {
		t.Fatal(err)
	}
	keepUTF16 = append(keepUTF16, p)
	return p
}

// TestFindSnapshotDevice_SkipsOtherSnapshotsAndFreesEach pins the core of the
// #12295 fallback: Query enumerates EVERY snapshot on the machine, so the
// device must come from the one whose SnapshotID matches, and every property
// set Next handed out must be freed, matched or not.
func TestFindSnapshotDevice_SkipsOtherSnapshotsAndFreesEach(t *testing.T) {
	want := `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7`
	other := utf16(t, `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy3`)
	mine := utf16(t, want)
	enum := &fakeSnapshotEnum{objs: []vssObjectProp{
		snapObj(testGUID(1), other),
		snapObj(testGUID(2), mine),
		snapObj(testGUID(3), other), // never reached
	}}

	got, err := findSnapshotDevice(testGUID(2), enum.next, enum.free)
	if err != nil {
		t.Fatalf("findSnapshotDevice: %v", err)
	}
	if got != want {
		t.Errorf("device = %q, want %q (the matching snapshot's, not the first one's)", got, want)
	}
	if enum.calls != 2 {
		t.Errorf("Next calls = %d, want 2: the search stops at the match", enum.calls)
	}
	if len(enum.freed) != 2 || enum.freed[0] != testGUID(1) || enum.freed[1] != testGUID(2) {
		t.Errorf("freed = %v, want both enumerated property sets freed", enum.freed)
	}
}

// TestFindSnapshotDevice_NotFoundIsAnError: when the enumeration ends without
// a usable device for snapID, the caller must get an error (so the volume is
// recorded as unprotected and read LIVE with a warning), never ("", nil).
func TestFindSnapshotDevice_NotFoundIsAnError(t *testing.T) {
	cases := map[string][]vssObjectProp{
		"empty enumeration":          nil,
		"only other snapshots":       {snapObj(testGUID(1), utf16(t, `\\?\x`))},
		"matching ID with no device": {snapObj(testGUID(2), nil)},
		"matching ID, wrong type": {{
			Type: vssObjectNone,
			Snap: vssSnapshotProp{SnapshotID: testGUID(2), SnapshotDeviceObject: uintptr(unsafe.Pointer(utf16(t, `\\?\x`)))},
		}},
	}
	for name, objs := range cases {
		t.Run(name, func(t *testing.T) {
			enum := &fakeSnapshotEnum{objs: objs}
			got, err := findSnapshotDevice(testGUID(2), enum.next, enum.free)
			if err == nil {
				t.Fatalf("want an error, got device %q", got)
			}
			if !strings.Contains(err.Error(), testGUID(2).String()) {
				t.Errorf("error %q should name the snapshot it could not resolve", err)
			}
			if len(enum.freed) != len(objs) {
				t.Errorf("freed %d property sets, want %d", len(enum.freed), len(objs))
			}
		})
	}
}

// TestFindSnapshotDevice_NextErrorPropagates: a failing Next must surface,
// after freeing whatever was already handed out.
func TestFindSnapshotDevice_NextErrorPropagates(t *testing.T) {
	boom := errors.New("vss: vtable[3] HRESULT 0x80042302")
	enum := &fakeSnapshotEnum{
		objs:    []vssObjectProp{snapObj(testGUID(1), utf16(t, `\\?\x`))},
		nextErr: boom,
	}
	if _, err := findSnapshotDevice(testGUID(2), enum.next, enum.free); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want it to wrap %v", err, boom)
	}
	if len(enum.freed) != 1 {
		t.Errorf("freed %d property sets, want 1", len(enum.freed))
	}
}
