package backup

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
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
func prepareSeedDigests(ctx context.Context, provider providers.BackupProvider, stateDir *os.Root, now time.Time) (string, error) {
	const decline = "unsupported_destination"
	p, ok := unwrapProvider(provider).(digestDestination)
	if !ok || !p.DigestCapable() {
		return decline, nil
	}
	var rec probeRecord
	var name string
	if id := p.DigestStorageIdentity(); stateDir != nil && id != "" {
		name = fmt.Sprintf("digest-%x.json", sha256.Sum256([]byte(id)))
		if exists, err := stateFileExists(stateDir, name); err != nil {
			return "", err
		} else if exists {
			data, err := securefs.ReadRegularInRoot(stateDir, name)
			if err != nil {
				return "", err
			}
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
			if err := rec.save(stateDir, name); err != nil {
				if errors.Is(err, ErrUntrustedStateDir) {
					return "", err
				}
				slog.Warn("Failed to save digest cache", "error", err)
			}
		}
	}
	if rec.Single == "" && rec.Multipart == "" {
		return decline, nil
	}
	return "", p.EnableDigests(rec.Single, rec.Multipart)
}

// A failed cache write only costs a repeat probe. Never expose half a result.
func (r probeRecord) save(root *os.Root, name string) error {
	tmp := ".digest-" + rand.Text()
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer func() {
		if err := root.Remove(tmp); err != nil && !os.IsNotExist(err) {
			slog.Warn("Failed to remove temporary digest cache file", "error", err)
		}
	}()
	if err := errors.Join(json.NewEncoder(f).Encode(r), f.Close()); err != nil {
		return err
	}
	if _, err := stateFileExists(root, name); err != nil {
		return err
	}
	return root.Rename(tmp, name)
}
