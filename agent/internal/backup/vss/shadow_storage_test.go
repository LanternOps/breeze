package vss

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

const (
	idC = `\\?\Volume{11111111-0000-0000-0000-000000000000}\`
	idD = `\\?\Volume{22222222-0000-0000-0000-000000000000}\`
	idX = `\\?\Volume{33333333-0000-0000-0000-000000000000}\` // has no drive letter
)

// volumeRef is how WMI names a volume in an association: an object path with
// the volume's id quoted and its backslashes doubled.
func volumeRef(id string) string {
	return `\\PC01\root\cimv2:Win32_Volume.DeviceID="` + strings.ReplaceAll(id, `\`, `\\`) + `"`
}

func copyRoot(n int) string {
	return fmt.Sprintf(`\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy%d`, n)
}

func TestShadowStorageOf(t *testing.T) {
	const gb = int64(1) << 30
	names := volumeNames{
		id: func(volume string) (string, error) {
			switch strings.ToUpper(volume) {
			case "C:":
				return idC, nil
			case "D:":
				return idD, nil
			}
			return "", errors.New("no such volume")
		},
		name: func(id string) string { return map[string]string{idC: "C:", idD: "D:"}[id] },
		free: func(id string) (int64, error) {
			if id == idD {
				return 0, errors.New("cannot read free space")
			}
			return 200 * gb, nil
		},
	}
	row := func(of, on, limit, used string) shadowStorageRow {
		return shadowStorageRow{Volume: volumeRef(of), DiffVolume: volumeRef(on), MaxSpace: limit, UsedSpace: used}
	}
	ownC := ShadowStorage{Volume: "C:", StorageVolume: "C:", LimitBytes: 10 * gb, UsedBytes: gb, FreeBytes: 200 * gb, OlderCopies: -1}

	roots := func(volumes []string) map[string]string {
		shadows := map[string]string{}
		for _, v := range volumes {
			shadows[v] = copyRoot(7)
		}
		return shadows
	}
	for _, tc := range []struct {
		name    string
		volumes []string
		rows    []shadowStorageRow
		want    map[string]ShadowStorage
	}{
		{
			name: "on the drive itself", volumes: []string{"C:"},
			rows: []shadowStorageRow{row(idC, idC, "10737418240", "1073741824")},
			want: map[string]ShadowStorage{"C:": ownC},
		},
		{
			name: "on another drive, whose free space cannot be read", volumes: []string{"C:"},
			rows: []shadowStorageRow{row(idC, idD, "10737418240", "1073741824")},
			want: map[string]ShadowStorage{"C:": {Volume: "C:", StorageVolume: "D:", LimitBytes: 10 * gb, UsedBytes: gb, FreeBytes: -1, OlderCopies: -1}},
		},
		{
			name: "on a volume without a drive letter", volumes: []string{"C:"},
			rows: []shadowStorageRow{row(idC, idX, "10737418240", "1073741824")},
			want: map[string]ShadowStorage{"C:": {Volume: "C:", StorageVolume: idX, LimitBytes: 10 * gb, UsedBytes: gb, FreeBytes: 200 * gb, OlderCopies: -1}},
		},
		{
			name: "one drive has none, another was not asked for", volumes: []string{"C:", "D:"},
			rows: []shadowStorageRow{row(idX, idX, "10737418240", "1"), row(idC, idC, "10737418240", "1073741824")},
			want: map[string]ShadowStorage{"C:": ownC},
		},
		{
			name: "no limit", volumes: []string{"C:", "D:"},
			rows: []shadowStorageRow{row(idC, idC, "18446744073709551615", "1073741824"), row(idD, idC, "-1", "1073741824")},
			want: map[string]ShadowStorage{
				"C:": {Volume: "C:", StorageVolume: "C:", UsedBytes: gb, FreeBytes: 200 * gb, OlderCopies: -1},
				"D:": {Volume: "D:", StorageVolume: "C:", UsedBytes: gb, FreeBytes: 200 * gb, OlderCopies: -1},
			},
		},
		{
			name: "the drive spelled in lower case, its id in upper case", volumes: []string{"c:"},
			rows: []shadowStorageRow{{
				Volume: strings.ToUpper(volumeRef(idC)), DiffVolume: volumeRef(idC), MaxSpace: "10737418240", UsedSpace: "1073741824",
			}},
			want: map[string]ShadowStorage{"c:": ownC},
		},
		{
			name: "answers that make no sense", volumes: []string{"C:", "D:", "E:"},
			rows: []shadowStorageRow{
				{}, row(idC, idC, "", "1"), row(idC, idC, "10", "many"), row(idC, idC, "0", "0"), row(idC, idC, "10", "-1"),
				{Volume: volumeRef(idD), DiffVolume: "D:", MaxSpace: "10", UsedSpace: "1"},
			},
			want: map[string]ShadowStorage{},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := shadowStorageOf(roots(tc.volumes), tc.rows, nil, names); got == nil || !reflect.DeepEqual(got, tc.want) {
				t.Errorf("got  %+v\nwant %+v", got, tc.want)
			}
		})
	}
}

// A server that does not know the field keeps a text it does not know and shows
// nothing, but names a list it does not know in a warning on every backup.
func TestShadowStorageTravelsAsText(t *testing.T) {
	meta := VSSMetadata{ShadowStorage: ShadowStorageList{
		{Volume: "C:", StorageVolume: "D:", LimitBytes: 10, UsedBytes: 7, HighestUsedBytes: 9, FreeBytes: 5},
		{Volume: "D:", StorageVolume: "D:", UsedBytes: 3, HighestUsedBytes: 3},
	}}
	data, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct{ ShadowStorage any }
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	const want = `[{"volume":"C:","storageVolume":"D:","limitBytes":10,"usedBytes":7,"highestUsedBytes":9},` +
		`{"volume":"D:","storageVolume":"D:","usedBytes":3,"highestUsedBytes":3}]`
	if wire.ShadowStorage != want {
		t.Errorf("got  %v\nwant %v", wire.ShadowStorage, want)
	}

	data, err = json.Marshal(VSSMetadata{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "shadowStorage") {
		t.Errorf("sent although nothing was read: %s", data)
	}
}

// The copy of the backup is number 7.
func TestOlderShadowCopies(t *testing.T) {
	names := volumeNames{
		id:   func(string) (string, error) { return idC, nil },
		name: func(string) string { return "C:" },
		free: func(string) (int64, error) { return 1, nil },
	}
	ours := shadowCopyRow{VolumeName: idC, DeviceObject: copyRoot(7), InstallDate: "20261227101500.500000+060"}
	older := shadowCopyRow{VolumeName: idC, DeviceObject: copyRoot(3), InstallDate: "20261227101500.499999+060"}
	// Later on the clock, but made earlier.
	olderElsewhere := shadowCopyRow{VolumeName: idC, DeviceObject: copyRoot(4), InstallDate: "20261227111400.000000+120"}
	newer := shadowCopyRow{VolumeName: idC, DeviceObject: copyRoot(8), InstallDate: "20261227101501.000000+060"}
	otherDrive := shadowCopyRow{VolumeName: idD, DeviceObject: copyRoot(1), InstallDate: "20250101000000.000000+060"}
	for _, tc := range []struct {
		name   string
		copies []shadowCopyRow
		want   int
	}{
		{"the oldest one", []shadowCopyRow{newer, otherDrive, ours}, 0},
		{"two older ones", []shadowCopyRow{olderElsewhere, newer, ours, older}, 2},
		{"spelled differently", []shadowCopyRow{{VolumeName: strings.ToUpper(idC), DeviceObject: strings.ToLower(copyRoot(7)), InstallDate: ours.InstallDate}, older}, 1},
		{"not listed", []shadowCopyRow{newer, older}, -1},
		{"without a time", []shadowCopyRow{{VolumeName: idC, DeviceObject: copyRoot(7)}, newer}, -1},
		{"next to one without a time", []shadowCopyRow{ours, {VolumeName: idC, DeviceObject: copyRoot(3), InstallDate: "soon"}}, -1},
		{"nothing read", nil, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows := []shadowStorageRow{{Volume: volumeRef(idC), DiffVolume: volumeRef(idC), MaxSpace: "10", UsedSpace: "1"}}
			got := shadowStorageOf(map[string]string{"C:": copyRoot(7)}, rows, tc.copies, names)["C:"]
			if got.LimitBytes != 10 || got.OlderCopies != tc.want {
				t.Errorf("%+v, want %d older copies", got, tc.want)
			}
		})
	}
}
