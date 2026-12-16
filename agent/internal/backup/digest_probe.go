package backup

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type digestDestination interface {
	DigestStorageIdentity() string
	DigestCapable() bool
	ProbeDigests(context.Context) (single, multipart string, err error)
	EnableDigests(single, multipart string) error
}

type probeRecord struct {
	Checked   time.Time
	Single    string
	Multipart string
}

// prepareSeedDigests is opt-in. Call after the reservation is final (a probe
// writes to it), before starting workers. An error is not an unsupported store.
func prepareSeedDigests(ctx context.Context, provider providers.BackupProvider, stateDir string, now time.Time) (string, error) {
	const decline = "unsupported_destination"
	p, ok := unwrapProvider(provider).(digestDestination)
	if !ok || !p.DigestCapable() {
		return decline, nil
	}
	var rec probeRecord
	var name string
	if id := p.DigestStorageIdentity(); stateDir != "" && id != "" {
		name = filepath.Join(stateDir, fmt.Sprintf("digest-%x.json", sha256.Sum256([]byte(id))))
		if data, err := os.ReadFile(name); err == nil {
			if json.Unmarshal(data, &rec) != nil || (rec.Single != "" && rec.Single != "A" && rec.Single != "B") || (rec.Multipart != "" && rec.Multipart != "A") {
				rec = probeRecord{}
			}
		}
	}
	if age := now.Sub(rec.Checked); rec.Checked.IsZero() || age < 0 || age >= 7*24*time.Hour {
		single, multi, err := p.ProbeDigests(ctx)
		if err != nil {
			return "", err
		}
		rec = probeRecord{now.UTC(), single, multi}
		if name != "" {
			rec.save(name)
		}
	}
	if rec.Single == "" && rec.Multipart == "" {
		return decline, nil
	}
	return "", p.EnableDigests(rec.Single, rec.Multipart)
}

// A failed cache write only costs a repeat probe. Never expose half a result.
func (r probeRecord) save(name string) {
	f, err := os.CreateTemp(filepath.Dir(name), ".digest-*")
	if err != nil {
		return
	}
	defer func() {
		if err := os.Remove(f.Name()); err != nil && !os.IsNotExist(err) {
			slog.Warn("Failed to remove temporary digest cache file", "error", err)
		}
	}()
	err = json.NewEncoder(f).Encode(r)
	if closeErr := f.Close(); err == nil && closeErr == nil {
		_ = os.Rename(f.Name(), name)
	}
}
