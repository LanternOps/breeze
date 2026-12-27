package vss

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

// Windows keeps shadow copies in a "shadow storage" with a limit per drive and
// deletes the oldest copies, in the end the one a backup reads from, when the
// limit is reached. This file turns what WMI says about it into numbers. Only
// the calls into Windows are in shadow_storage_windows.go.

// ShadowStorage is the space Windows gives the shadow copies of one drive.
type ShadowStorage struct {
	Volume string `json:"volume"` // the drive that is copied: "C:"
	// StorageVolume is the drive the copies are kept on, often the same one.
	// A volume without a drive letter is named by its id.
	StorageVolume    string `json:"storageVolume"`
	LimitBytes       int64  `json:"limitBytes,omitempty"` // 0 is no limit
	UsedBytes        int64  `json:"usedBytes"`
	HighestUsedBytes int64  `json:"highestUsedBytes"` // over a whole run

	FreeBytes int64 `json:"-"` // free on StorageVolume, -1 when unknown
}

// ShadowStorageList goes to the server as text that holds the list. Servers up
// to v0.134 keep a text they do not know and show nothing, but report a list
// they do not know as a warning on every backup (sanitizeVssMetadata).
type ShadowStorageList []ShadowStorage

func (l ShadowStorageList) MarshalJSON() ([]byte, error) {
	list, err := json.Marshal([]ShadowStorage(l))
	if err != nil {
		return nil, err
	}
	return json.Marshal(string(list))
}

// ShadowStorageReader is a Provider that can say how much space the shadow
// copies of volumes have and use. The answer is keyed by the names asked for. A
// volume Windows says nothing useful about is missing from it. The call can hang
// for as long as Windows does, so no backup may wait for it.
type ShadowStorageReader interface {
	ReadShadowStorage(volumes []string) (map[string]ShadowStorage, error)
}

// shadowStorageRow is one Win32_ShadowStorage. The field names are those of the
// class. WMI hands its 64-bit numbers out as text.
type shadowStorageRow struct {
	Volume, DiffVolume, MaxSpace, UsedSpace string
}

// volumeNames is what Windows knows about volumes: the id behind a drive
// ("C:"), the drive letter of an id ("" for none), and the free space.
type volumeNames struct {
	id   func(volume string) (string, error)
	name func(id string) string
	free func(id string) (int64, error)
}

func shadowStorageOf(volumes []string, rows []shadowStorageRow, names volumeNames) map[string]ShadowStorage {
	found := map[string]ShadowStorage{}
	for _, volume := range volumes {
		id, err := names.id(volume)
		if err != nil {
			continue
		}
		for _, row := range rows {
			if !strings.EqualFold(volumeIDOfRef(row.Volume), id) {
				continue
			}
			storage, ok := row.storage(names)
			if !ok {
				continue
			}
			if storage.Volume = names.name(id); storage.Volume == "" {
				storage.Volume = volume
			}
			found[volume] = storage
			break
		}
	}
	return found
}

func (row shadowStorageRow) storage(names volumeNames) (ShadowStorage, bool) {
	on := volumeIDOfRef(row.DiffVolume)
	used, err := strconv.ParseInt(row.UsedSpace, 10, 64)
	limit, limited, ok := parseShadowLimit(row.MaxSpace)
	if on == "" || err != nil || used < 0 || !ok {
		return ShadowStorage{}, false
	}
	s := ShadowStorage{StorageVolume: names.name(on), UsedBytes: used, FreeBytes: -1}
	if limited {
		s.LimitBytes = limit
	}
	if s.StorageVolume == "" {
		s.StorageVolume = on
	}
	if free, err := names.free(on); err == nil {
		s.FreeBytes = free
	}
	return s, true
}

// parseShadowLimit reads MaxSpace. No limit is -1, which an unsigned number
// shows as its highest value.
func parseShadowLimit(text string) (limit int64, limited, ok bool) {
	if text == "-1" {
		return 0, false, true
	}
	n, err := strconv.ParseUint(text, 10, 64)
	if err != nil || n == 0 {
		return 0, false, false
	}
	if n > math.MaxInt64 {
		return 0, false, true
	}
	return int64(n), true, true
}

// volumeIDOfRef takes the volume id out of a reference to a Win32_Volume, which
// is quoted there with its backslashes doubled:
//
//	Win32_Volume.DeviceID="\\\\?\\Volume{6c3f…}\\"
func volumeIDOfRef(ref string) string {
	_, quoted, found := strings.Cut(ref, `"`)
	id, isEnd := strings.CutSuffix(quoted, `"`)
	if !found || !isEnd {
		return ""
	}
	return strings.ReplaceAll(id, `\\`, `\`)
}
