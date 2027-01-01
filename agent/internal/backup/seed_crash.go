package backup

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"runtime"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// The layout lock covers the seed upload coordinator. Only a file whose marker
// survives until the next slice was in flight at an abnormal end. Consume the
// marker on open so an intervening clean slice (even an empty one) breaks the
// streak. Keep paths as bytes, including names JSON strings cannot represent.
//
// A crash says nothing about its cause: the machine may have been switched off.
// So a file gets three tries. After the first abnormal end it goes alone, and
// after the second it is put off until the series has nothing else to upload.
// Only a third one, again alone, sets it aside for the rest of the series.
type seedCrashes struct {
	dir       *os.Root
	previous  map[string]bool
	rate      float64
	largeRate float64
	deferred  string
	progress  *seedProgress
	log       *os.File
	size      int64
	heads     [1 << 16]int64
}

// Final marks the last try. Repeated alone cannot tell it from the second
// one when the process ends between the record of that one and the removal of
// its marker. A helper that does not know Final gives the file up here, which
// it always does after two.
type seedFlight struct {
	Path     []byte
	Repeated bool
	Final    bool `json:",omitempty"`
}

func openSeedCrashes(dir *os.Root) (*seedCrashes, error) {
	return openSeedCrashesWithReplay(dir, nil)
}

func openSeedCrashesWithReplay(dir *os.Root, replay *journalSpool) (*seedCrashes, error) {
	c := &seedCrashes{dir: dir}
	exists, err := stateFileExists(dir, "outstanding")
	if err != nil {
		return nil, err
	}
	if exists {
		c.log, err = securefs.OpenRegularInRoot(dir, "outstanding", true)
	} else {
		if err := checkSeedSpace(dir, 0); err != nil {
			return nil, err
		}
		c.log, err = dir.OpenFile("outstanding", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	}
	if err != nil {
		return nil, localWriteError(err)
	}
	if err := c.restore(replay); err != nil {
		return nil, errors.Join(err, c.close())
	}
	return c, nil
}

func (c *seedCrashes) close() error { return c.log.Close() }

type seedRates struct {
	Rate, LargeRate float64
	Deferred        []byte
	Progress        *seedProgress `json:",omitempty"`
}

var errDamagedOutstanding = errors.New("invalid seed outstanding record")

// Only a torn final append may be discarded. If nonzero bytes follow
// a bad frame we cannot trust the bucket links. Warn and forget the
// whole index so every affected file becomes eligible for retry.
func (c *seedCrashes) repair(offset int64) error {
	var buf [4096]byte
	for {
		n, err := c.log.ReadAt(buf[:], offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if len(bytes.Trim(buf[:n], "\x00")) != 0 {
			log.Warn("damaged seed outstanding log, retrying all files", "offset", c.size)
			clear(c.heads[:])
			c.size = 0
			break
		}
		if n == 0 {
			log.Warn("truncating damaged seed outstanding tail, retrying lost entries", "offset", c.size)
			break
		}
		offset += int64(n)
	}
	return c.log.Truncate(c.size)
}

func (c *seedCrashes) restore(replay *journalSpool) error {
	for {
		item, n, err := c.read(c.size)
		if n == 0 && errors.Is(err, io.EOF) {
			break
		}
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, errDamagedOutstanding) {
			return err
		}
		bucket := seedBucket(item.Path)
		if err != nil || item.Previous != c.heads[bucket] {
			if err := c.repair(c.size + int64(n)); err != nil {
				return err
			}
			break
		}
		c.heads[bucket] = c.size + 1
		c.size += int64(n)
	}
	// Without the rates the next upload measures them again.
	if err := readSeedRecord(c.dir, "rate", func(data []byte) error {
		if len(data) > 0 && data[0] == '{' {
			var hints seedRates
			if err := json.Unmarshal(data, &hints); err != nil {
				return err
			}
			c.rate, c.largeRate, c.deferred, c.progress = hints.Rate, hints.LargeRate, string(hints.Deferred), hints.Progress
			return nil
		}
		return json.Unmarshal(data, &c.rate)
	}); err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, errDamagedRecord) {
		return err
	}
	var last []seedFlight
	err := readSeedRecord(c.dir, "flight", func(data []byte) error {
		if len(data) > 0 && data[0] == '{' {
			// Accept the original single-file marker after a binary upgrade.
			last = make([]seedFlight, 1)
			return json.Unmarshal(data, &last[0])
		}
		return json.Unmarshal(data, &last)
	})
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if errors.Is(err, errDamagedRecord) {
		// Which files were in flight is unknown. All of them are tried again.
		return c.end()
	}
	if err != nil {
		return err
	}
	if len(last) == 0 || len(last) > max(1, uploadConcurrency)*uploadWindowPerWorker {
		return errors.New("invalid seed flight marker size")
	}
	// A stale directory entry can survive a crash after a journal append.
	// Stream the existing replay only when recovering a marker. Retain
	// at most one upload window of keys, even on very large journals.
	committed := make(map[string]bool, len(last))
	if replay != nil {
		for _, item := range last {
			committed[string(item.Path)] = false
		}
		if err := replay.Drain(func(line journalEntryLine) error {
			key := journalEntryKey(line.SnapshotFile)
			if _, ok := committed[key]; ok {
				committed[key] = true
			}
			return nil
		}); err != nil {
			return err
		}
	}
	c.previous = make(map[string]bool, len(last))
	for _, item := range last {
		if committed[string(item.Path)] {
			continue
		}
		if !item.Repeated {
			c.previous[string(item.Path)] = true
			continue
		}
		var err error
		if item.Final {
			err = c.record(string(item.Path), "set_aside_after_crashes")
		} else {
			err = c.putOff(string(item.Path))
		}
		if err != nil {
			return err
		}
		if err := c.log.Sync(); err != nil {
			return err
		}
	}
	return c.end()
}

func (c *seedCrashes) suspect(path string) bool { return c.previous[path] }

// A batch can include healthy neighbours of a crashed upload. Retry each
// suspect in isolation so only the culprit can appear in both markers.
func (c *seedCrashes) begin(paths ...string) error {
	if len(paths) == 0 || len(paths) > max(1, uploadConcurrency)*uploadWindowPerWorker {
		return errors.New("invalid seed flight batch size")
	}
	batch := make([]seedFlight, len(paths))
	for i, path := range paths {
		item, err := c.lookup(path)
		if err != nil {
			return err
		}
		final := item.Crashes >= crashesBeforeLastTry
		repeated := final || c.suspect(path)
		if repeated && len(paths) != 1 {
			return errors.New("seed crash suspect requires isolated upload")
		}
		batch[i] = seedFlight{[]byte(path), repeated, final}
	}
	return c.replace("flight", batch)
}

func (c *seedCrashes) end() error {
	if err := c.dir.Remove("flight"); err != nil || runtime.GOOS == "windows" {
		return err
	}
	dir, err := c.dir.Open(".")
	if err != nil {
		return err
	}
	err = dir.Sync()
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		err = nil
	}
	return errors.Join(err, dir.Close())
}

func (c *seedCrashes) saveRate(rate float64) error {
	if err := c.replace("rate", seedRates{rate, c.largeRate, []byte(c.deferred), c.progress}); err != nil {
		return err
	}
	c.rate = rate
	return nil
}

func (c *seedCrashes) replace(name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return c.replaceBytes(name, data)
}

func (c *seedCrashes) replaceBytes(name string, data []byte) error {
	const tmp = "admission.tmp"
	if stale, err := stateFileExists(c.dir, tmp); err != nil {
		return err
	} else if stale {
		if err := c.dir.Remove(tmp); err != nil {
			return err
		}
	}
	return writeSeedBytes(c.dir, tmp, name, data, true)
}

// Outstanding entries can outnumber the manifest sample. Index their
// append-only file with a fixed 512 KiB table of one-based offsets. A bucket
// narrows the search only; always compare the original path byte for byte.
type outstandingRecord struct {
	Path          []byte
	Reason        string
	Previous      int64
	Ordinal       int           `json:",omitempty"`
	Failures      int           `json:",omitempty"`
	Windows       int           `json:",omitempty"`
	WindowOrdinal int           `json:",omitempty"`
	LongestWindow time.Duration `json:",omitempty"`
	Crashes       int           `json:",omitempty"` // consecutive abnormal ends, once they put the file off
	Size          int64         `json:",omitempty"` // of the file in the longest window
	Stops         int           `json:",omitempty"` // tries that a clean stop ended
	Turns         int           `json:",omitempty"` // closing parts that ended without the file although it had its turn
	Skipped       int           `json:",omitempty"` // the last closing part that had too little time left for it
	Late          bool          `json:",omitempty"` // it was skipped in two parts in a row
}

const crashesBeforeLastTry = 2

// putOff reports whether the file waits until everything else is stored, after
// two crashes or because it never got a turn.
func (r outstandingRecord) putOff() bool {
	return (r.Crashes >= crashesBeforeLastTry || r.Late) && r.open()
}

func (r outstandingRecord) open() bool { return r.Reason == "" || r.Reason == "unreadable" }

// inert gives a record without a reason or a count one that means nothing. A
// helper before this rule takes it for damage otherwise and forgets all others.
// No slice has an ordinal below one, so this failure adds to none.
func (r outstandingRecord) inert() outstandingRecord {
	if r.Reason == "" && r.Failures == 0 && r.Windows == 0 {
		r.Ordinal, r.Failures = -1, 1
	}
	return r
}

// at is the record for a file that has another size now. An upload takes in
// proportion to the size: a time that was too short for more bytes says less
// about fewer of them. It says nothing new about more of them. The time may
// have been a slow night, and a larger file gets the same chance after it.
func (r outstandingRecord) at(size int64) outstandingRecord {
	if size < r.Size {
		r.LongestWindow = time.Duration(float64(r.LongestWindow) * float64(size) / float64(r.Size))
		r.Size = size
	}
	return r
}

// givenUp is the reason for a file that did not get through in time.
func (r outstandingRecord) givenUp() string {
	if r.Stops > 1 && r.Stops >= r.Windows {
		return "set_aside_after_crashes"
	}
	return "too_large_for_session"
}

func nearly(d, whole time.Duration) bool { return d >= whole/20*19 }

// worthTrying reports whether an upload that may take this long can end better
// than the ones that ran out of time. A window of the same length gets another
// chance, for a slower night, unless longer ones are known to come.
func (r outstandingRecord) worthTrying(available, longest time.Duration) bool {
	return available > r.LongestWindow || r.Windows > 0 && nearly(available, r.LongestWindow) && nearly(available, longest)
}

func (r outstandingRecord) valid() bool {
	if len(r.Path) == 0 || r.Crashes < 0 || r.Crashes > crashesBeforeLastTry || r.Failures < 0 || r.Failures > 2 || r.Windows < 0 || r.Windows > 2 {
		return false
	}
	if r.Windows > 0 && r.LongestWindow <= 0 {
		return false
	}
	return r.Reason != "" || r.Failures > 0 || r.Windows > 0
}

func seedBucket(path []byte) uint16 {
	sum := sha256.Sum256(path)
	return binary.BigEndian.Uint16(sum[:])
}

func (c *seedCrashes) read(offset int64) (outstandingRecord, int, error) {
	var item outstandingRecord
	var header [4]byte
	n, err := c.log.ReadAt(header[:], offset)
	if err != nil {
		return item, n, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length > 1<<20 {
		return item, n, errDamagedOutstanding
	}
	data := make([]byte, length)
	m, err := c.log.ReadAt(data, offset+4)
	if err == nil {
		if json.Unmarshal(data, &item) != nil || !item.valid() {
			err = errDamagedOutstanding
		}
	}
	return item, n + m, err
}

func (c *seedCrashes) reason(path string) (string, error) {
	item, err := c.lookup(path)
	return item.Reason, err
}

func (c *seedCrashes) lookup(path string) (outstandingRecord, error) {
	for pos := c.heads[seedBucket([]byte(path))]; pos != 0; {
		item, _, err := c.read(pos - 1)
		if err != nil {
			return outstandingRecord{}, err
		}
		if string(item.Path) == path {
			return item, nil
		}
		if item.Previous < 0 || item.Previous >= pos {
			return outstandingRecord{}, errors.New("invalid seed outstanding offset")
		}
		pos = item.Previous
	}
	return outstandingRecord{}, nil
}

func (c *seedCrashes) record(path, reason string) error {
	// Reconciliation retries unreadable files. A retry that keeps crashing
	// or exhausts its allowance must replace that retryable verdict.
	prior, err := c.lookup(path)
	if err != nil || prior.Reason != "" && (prior.Reason != "unreadable" || prior.Reason == reason) {
		return err
	}
	return c.appendRecord(outstandingRecord{Path: []byte(path), Reason: reason, Crashes: prior.Crashes})
}

// putOff keeps a file for the end of the series. Repeating it changes nothing.
func (c *seedCrashes) putOff(path string) error {
	item, err := c.lookup(path)
	if err != nil || !item.open() || item.Crashes >= crashesBeforeLastTry {
		return err
	}
	item.Path, item.Crashes = []byte(path), crashesBeforeLastTry
	return c.appendRecord(item.inert())
}

// forget lets a stored file start from zero. It may change and be uploaded
// again before the series closes.
func (c *seedCrashes) forget(path string) error {
	item, err := c.lookup(path)
	if err != nil || !item.putOff() && (!item.open() || item.LongestWindow == 0) {
		return err
	}
	return c.appendRecord(outstandingRecord{Path: []byte(path), Reason: item.Reason}.inert())
}

func (c *seedCrashes) appendRecord(item outstandingRecord) error {
	bucket := seedBucket(item.Path)
	item.Previous = c.heads[bucket]
	data, err := json.Marshal(item)
	if err != nil {
		return err
	}
	buf := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
	if err := checkSeedSpace(c.dir, uint64(len(data)+len(buf))); err != nil {
		return err
	}
	n, err := c.log.WriteAt(append(buf, data...), c.size)
	if err != nil {
		return localWriteError(err)
	}
	c.heads[bucket] = c.size + 1
	c.size += int64(n)
	return nil
}
