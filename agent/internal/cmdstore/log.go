package cmdstore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/breeze-rmm/agent/internal/atomicrename"
	"github.com/google/uuid"
)

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// record is one line of the log: the state an id moved to. Every line is
// complete on its own, so replaying a log keeps the last line of each id.
type record struct {
	V     int    `json:"v"`
	Seq   uint64 `json:"seq"`
	ID    string `json:"id"`
	Type  string `json:"type"`
	State State  `json:"state"`
	// DisownedFor is the reconcile request a disowned line is bound to.
	DisownedFor string `json:"request,omitempty"`
	// At is the wall clock in milliseconds, on acked lines only: their expiry
	// is the one thing that uses it.
	At int64 `json:"at,omitempty"`
	// Up is the store's own uptime in milliseconds (see Store.upNow).
	Up int64 `json:"up"`

	// unsaved marks a state only this process knows: its line did not reach
	// the disk.
	unsaved bool
}

// prologue is a log's first line. It binds the log to its store, and makes an
// emptied log file distinguishable from a store that accepted nothing.
type prologue struct {
	V       int    `json:"v"`
	StoreID string `json:"storeId"`
	Seq     uint64 `json:"seq"`
	Up      int64  `json:"up"`
}

func checksum(body []byte) string {
	return fmt.Sprintf("%08x", crc32.Checksum(body, castagnoli))
}

// encodeLine returns v as JSON, a tab, the CRC-32C of the JSON, a newline.
func encodeLine(v any) ([]byte, error) {
	body, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	sum := checksum(body)
	body = append(body, '\t')
	body = append(body, sum...)
	return append(body, '\n'), nil
}

var errChecksum = errors.New("checksum does not match")

// decodeLine reads a line without its newline. errChecksum means the bytes are
// not what was written; any other error means they are, but not understood.
func decodeLine(line []byte, v any) error {
	const sumLen = 2 * crc32.Size
	split := len(line) - sumLen - 1
	if split < 1 || line[split] != '\t' || checksum(line[:split]) != string(line[split+1:]) {
		return errChecksum
	}
	return json.Unmarshal(line[:split], v)
}

// parsedLog is a log file read back.
type parsedLog struct {
	head    prologue
	records map[string]record
	lastSeq uint64
	lastUp  int64
	// previousSeq is the sequence number of the last line read.
	previousSeq uint64
	// good is the length of the log without a torn end.
	good int64
	torn bool
}

// parseLog replays raw. If only its end cannot be read, torn is set and good
// excludes it. That is what a crash during a write leaves, but damage to
// durable lines can look the same: see cutTail. Any other fault is an error.
func parseLog(raw []byte) (parsedLog, error) {
	p := parsedLog{records: make(map[string]record)}
	for offset, first := 0, true; offset < len(raw); first = false {
		length := bytes.IndexByte(raw[offset:], '\n')
		if first {
			// Written with a rename, so it is never torn.
			if length < 0 {
				return p, errors.New("log has no first line")
			}
			if err := decodeLine(raw[offset:offset+length], &p.head); err != nil {
				return p, fmt.Errorf("log's first line: %w", err)
			}
			if p.head.V != formatVersion || p.head.StoreID == "" {
				return p, fmt.Errorf("log's first line: unknown format %d", p.head.V)
			}
			p.lastSeq, p.lastUp = p.head.Seq, p.head.Up
			offset += length + 1
			p.good = int64(offset)
			continue
		}
		if length < 0 {
			p.torn = true
			return p, nil
		}
		var rec record
		err := decodeLine(raw[offset:offset+length], &rec)
		offset += length + 1
		if errors.Is(err, errChecksum) && offset == len(raw) {
			p.torn = true
			return p, nil
		}
		if err == nil {
			err = p.apply(rec)
		}
		if err != nil {
			return p, fmt.Errorf("log line ending at byte %d: %w", offset, err)
		}
		p.good = int64(offset)
	}
	if p.head.StoreID == "" {
		return p, errors.New("log is empty")
	}
	return p, nil
}

// apply checks one line and makes it the state of its id.
func (p *parsedLog) apply(rec record) error {
	if rec.V != formatVersion {
		return fmt.Errorf("unknown format %d", rec.V)
	}
	var valid bool
	if rec.ID, valid = canonicalID(rec.ID); !valid {
		return errors.New("command id is not a UUID")
	}
	switch rec.State {
	case StateAccepted, StateFinished, StateAcked:
	case StateDisowned:
		if rec.DisownedFor, valid = canonicalID(rec.DisownedFor); !valid {
			return errors.New("disowned line names no request")
		}
	default:
		return fmt.Errorf("unknown state %q", rec.State)
	}
	// Compaction writes the surviving lines in order, at or below the
	// prologue's number; appended lines follow above it.
	if rec.Seq <= p.previousSeq {
		return fmt.Errorf("sequence %d after %d", rec.Seq, p.previousSeq)
	}
	p.previousSeq = rec.Seq
	p.lastSeq = max(p.lastSeq, rec.Seq)
	p.lastUp = max(p.lastUp, rec.Up)
	p.records[rec.ID] = rec
	return nil
}

func logName(n int) string { return "accept-" + strconv.Itoa(n) + ".log" }

// logNumber returns n for "accept-<n>.log".
func logNumber(name string) (int, bool) {
	digits, ok := strings.CutPrefix(name, "accept-")
	if !ok {
		return 0, false
	}
	digits, ok = strings.CutSuffix(digits, ".log")
	if !ok {
		return 0, false
	}
	n, err := strconv.Atoi(digits)
	return n, err == nil && n > 0
}

// logFile is the open log. Lines are written at an explicit offset, not in
// append mode: Windows refuses to truncate a handle opened to append.
type logFile struct {
	f    *os.File
	path string
	n    int
	size int64
	// dirty means bytes past size may be on disk after a failed append. They
	// must go before the next write, or they would be damage in the middle.
	dirty bool
}

func openLog(dir string, n int, size int64) (*logFile, error) {
	path := filepath.Join(dir, logName(n))
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	return &logFile{f: f, path: path, n: n, size: size}, nil
}

// append writes line and returns nil only once it is on disk.
func (l *logFile) append(line []byte) error {
	if l.dirty {
		if err := l.truncate(); err != nil {
			return fmt.Errorf("remove an incomplete line: %w", err)
		}
	}
	l.dirty = true
	err := fault("append.write", l.path)
	if err == nil {
		_, err = l.f.WriteAt(line, l.size)
	}
	if err == nil {
		err = syncFile(l.f, l.path)
	}
	if err != nil {
		_ = l.truncate() // stays dirty if this fails too
		return err
	}
	l.size += int64(len(line))
	l.dirty = false
	return nil
}

func (l *logFile) truncate() error {
	if err := fault("log.truncate", l.path); err != nil {
		return err
	}
	if err := l.f.Truncate(l.size); err != nil {
		return err
	}
	l.dirty = false
	return nil
}

func syncFile(f *os.File, path string) error {
	if err := fault("file.sync", path); err != nil {
		return err
	}
	if err := fsync(f); err != nil {
		return err
	}
	return fault("file.synced", path)
}

// fsync is every sync of a file or directory; tests replace it to see them.
var fsync = (*os.File).Sync

const tmpSuffix = ".tmp"

// replaceFile puts content at path through a temporary file and a rename.
// landed reports whether path may already hold the new content when err is not
// nil: the rename happened but could not be made durable.
func replaceFile(path string, content []byte) (landed bool, err error) {
	tmp := path + tmpSuffix
	if err := writeNewFile(tmp, content); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := fault("file.rename", path); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := atomicrename.Replace(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := fault("file.renamed", path); err != nil {
		return true, err
	}
	return true, syncDir(filepath.Dir(path))
}

func writeNewFile(path string, content []byte) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := fault("file.write", path); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(content)
	if err == nil {
		err = syncFile(f, path)
	}
	return errors.Join(err, f.Close())
}

// newRandomID returns a random (version 4) UUID in the only form the server
// takes for a session id.
func newRandomID() (string, error) {
	var id uuid.UUID
	if err := readRandom(id[:]); err != nil {
		return "", err
	}
	id[6] = id[6]&0x0f | 0x40 // version 4
	id[8] = id[8]&0x3f | 0x80 // RFC 9562 variant
	return id.String(), nil
}
