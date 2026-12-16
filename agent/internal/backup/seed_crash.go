package backup

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// The layout lock covers the seed upload coordinator. Only a file whose marker
// survives until the next slice was in flight at an abnormal end. Consume the
// marker on open so an intervening clean slice (even an empty one) breaks the
// streak. Keep paths as bytes, including names JSON strings cannot represent.
type seedCrashes struct {
	dir      *os.Root
	previous map[string]bool
	rate     float64
	log      *os.File
	size     int64
	heads    [1 << 16]int64
}

type seedFlight struct {
	Path     []byte
	Repeated bool
}

func openSeedCrashes(dir *os.Root) (*seedCrashes, error) {
	c := &seedCrashes{dir: dir}
	exists, err := stateFileExists(dir, "outstanding")
	if err != nil {
		return nil, err
	}
	if exists {
		c.log, err = securefs.OpenRegularInRoot(dir, "outstanding", true)
	} else {
		c.log, err = dir.OpenFile("outstanding", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	}
	if err != nil {
		return nil, err
	}
	if err := c.restore(); err != nil {
		return nil, errors.Join(err, c.close())
	}
	return c, nil
}

func (c *seedCrashes) close() error { return c.log.Close() }

func (c *seedCrashes) restore() error {
	for {
		item, n, err := c.read(c.size)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			// Only a torn final append may be discarded.
			if n != 0 {
				if err := c.log.Truncate(c.size); err != nil {
					return err
				}
			}
			break
		}
		if err != nil {
			return err
		}
		bucket := seedBucket(item.Path)
		if item.Previous != c.heads[bucket] {
			return errors.New("broken seed outstanding chain")
		}
		c.heads[bucket] = c.size + 1
		c.size += int64(n)
	}
	if ok, err := stateFileExists(c.dir, "rate"); err != nil {
		return err
	} else if ok {
		data, err := securefs.ReadRegularInRoot(c.dir, "rate")
		if err != nil {
			return err
		}
		if err := json.Unmarshal(data, &c.rate); err != nil {
			return err
		}
	}
	ok, err := stateFileExists(c.dir, "flight")
	if err != nil || !ok {
		return err
	}
	data, err := securefs.ReadRegularInRoot(c.dir, "flight")
	if err != nil {
		return err
	}
	var last []seedFlight
	if len(data) > 0 && data[0] == '{' {
		// Accept the original single-file marker after a binary upgrade.
		last = make([]seedFlight, 1)
		if err := json.Unmarshal(data, &last[0]); err != nil {
			return err
		}
	} else if err := json.Unmarshal(data, &last); err != nil {
		return err
	}
	if len(last) == 0 || len(last) > max(1, uploadConcurrency)*uploadWindowPerWorker {
		return errors.New("invalid seed flight marker size")
	}
	c.previous = make(map[string]bool, len(last))
	for _, item := range last {
		if item.Repeated {
			if err := c.record(string(item.Path), "set_aside_after_crashes"); err != nil {
				return err
			}
			if err := c.log.Sync(); err != nil {
				return err
			}
		} else {
			c.previous[string(item.Path)] = true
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
		repeated := c.suspect(path)
		if repeated && len(paths) != 1 {
			return errors.New("seed crash suspect requires isolated upload")
		}
		batch[i] = seedFlight{[]byte(path), repeated}
	}
	return c.replace("flight", batch)
}

func (c *seedCrashes) end() error { return c.dir.Remove("flight") }

func (c *seedCrashes) saveRate(rate float64) error {
	if err := c.replace("rate", rate); err != nil {
		return err
	}
	c.rate = rate
	return nil
}

func (c *seedCrashes) replace(name string, value any) error {
	const tmp = "admission.tmp"
	if stale, err := stateFileExists(c.dir, tmp); err != nil {
		return err
	} else if stale {
		if err := c.dir.Remove(tmp); err != nil {
			return err
		}
	}
	f, err := c.dir.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if err := errors.Join(json.NewEncoder(f).Encode(value), f.Sync(), f.Close()); err != nil {
		return err
	}
	return c.dir.Rename(tmp, name)
}

// Outstanding entries can outnumber the manifest sample. Index their
// append-only file with a fixed 512 KiB table of one-based offsets. A bucket
// narrows the search only; always compare the original path byte for byte.
type outstandingRecord struct {
	Path     []byte
	Reason   string
	Previous int64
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
		return item, n, errors.New("invalid seed outstanding record length")
	}
	data := make([]byte, length)
	m, err := c.log.ReadAt(data, offset+4)
	if err == nil {
		err = json.Unmarshal(data, &item)
	}
	return item, n + m, err
}

func (c *seedCrashes) reason(path string) (string, error) {
	for pos := c.heads[seedBucket([]byte(path))]; pos != 0; {
		item, _, err := c.read(pos - 1)
		if err != nil {
			return "", err
		}
		if string(item.Path) == path {
			return item.Reason, nil
		}
		if item.Previous < 0 || item.Previous >= pos {
			return "", errors.New("invalid seed outstanding offset")
		}
		pos = item.Previous
	}
	return "", nil
}

func (c *seedCrashes) record(path, reason string) error {
	if prior, err := c.reason(path); prior != "" || err != nil {
		return err
	}
	bucket := seedBucket([]byte(path))
	data, err := json.Marshal(outstandingRecord{[]byte(path), reason, c.heads[bucket]})
	if err != nil {
		return err
	}
	buf := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
	n, err := c.log.WriteAt(append(buf, data...), c.size)
	if err != nil {
		return err
	}
	c.heads[bucket] = c.size + 1
	c.size += int64(n)
	return nil
}
