package rollback

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// recordingBackend counts every backend call reconciliation can make and
// records SetAside, which moves the backend's own recovery files aside.
type recordingBackend struct {
	fakeBackend
	finalize, setAside, healthChecks atomic.Int32
}

func (b *recordingBackend) Finalize(context.Context, Directive) error {
	b.finalize.Add(1)
	return nil
}

func (b *recordingBackend) Healthy(ctx context.Context, d Directive) (bool, error) {
	b.healthChecks.Add(1)
	return b.fakeBackend.Healthy(ctx, d)
}

func (b *recordingBackend) SetAside(context.Context) error {
	b.setAside.Add(1)
	return nil
}

func (b *recordingBackend) touched() int32 {
	return b.prepare.Load() + b.swap.Load() + b.restart.Load() + b.recover.Load() + b.finalize.Load() + b.healthChecks.Load()
}

func reconcileEngine(t *testing.T, backend Backend, now time.Time, version string) (*Engine, Directive, string) {
	t.Helper()
	signedAt := time.Date(2026, 8, 25, 12, 0, 0, 0, time.UTC)
	d, key := signedDirective(t, signedAt)
	statePath := filepath.Join(t.TempDir(), "agent-rollback-state.json")
	engine := NewEngine(NewStore(statePath), Environment{DeviceID: d.DeviceID, OrgID: d.OrgID, Platform: d.Platform, Architecture: d.Architecture, CurrentVersion: version, Now: func() time.Time { return now }, Backend: backend, VerifySignature: func(keyID string, payload, signature []byte) error {
		if keyID != "key-1" || !ed25519.Verify(key, payload, signature) {
			return errors.New("untrusted")
		}
		return nil
	}})
	return engine, d, statePath
}

// writeActiveRecord writes rec as the active record together with the
// record of the agent having begun it, as Execute writes both.
func writeActiveRecord(t *testing.T, engine *Engine, rec record) {
	t.Helper()
	writeRecordOnly(t, engine, rec)
	writeBegunRecord(t, engine.store.path, rec.Directive.RollbackID, rec.Digest)
}

// writeRecordOnly writes rec as the active record and nothing else.
func writeRecordOnly(t *testing.T, engine *Engine, rec record) {
	t.Helper()
	state := stateFile{SchemaVersion: 1, Active: &rec, Tombstones: map[string]record{}}
	if err := engine.store.saveLocked(state); err != nil {
		t.Fatal(err)
	}
}

// begunRecordPath is where the agent records the directive it began, beside
// the state file.
func begunRecordPath(statePath string) string {
	return filepath.Join(filepath.Dir(statePath), "agent-rollback-begun.json")
}

func writeBegunRecord(t *testing.T, statePath, rollbackID, digest string) {
	t.Helper()
	payload := []byte(`{"schemaVersion":1,"rollbackId":"` + rollbackID + `","digest":"` + digest + `"}`)
	if err := os.WriteFile(begunRecordPath(statePath), payload, 0o600); err != nil {
		t.Fatal(err)
	}
}

func digestOf(t *testing.T, d Directive) string {
	t.Helper()
	payload, err := CanonicalBytes(d)
	if err != nil {
		t.Fatal(err)
	}
	return digestHex(payload)
}

func resign(t *testing.T, d Directive) Directive {
	t.Helper()
	_, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := CanonicalBytes(d)
	if err != nil {
		t.Fatal(err)
	}
	d.DirectiveSignature = base64.StdEncoding.EncodeToString(ed25519.Sign(private, payload))
	return d
}

// TestReconcileRefusesStateRecordThatDoesNotVerify: a state record whose
// directive does not verify against the pinned key, the device, or its own
// digest is not acted on. Nothing is recovered, finalized or restarted; the
// record and the backend's recovery files are set aside, and the agent goes
// on starting with no active rollback.
func TestReconcileRefusesStateRecordThatDoesNotVerify(t *testing.T) {
	now := time.Date(2026, 8, 25, 12, 0, 30, 0, time.UTC)
	cases := map[string]func(t *testing.T, d Directive) record{
		"signed by another key": func(t *testing.T, d Directive) record {
			d = resign(t, d)
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged}
		},
		"changed after signing": func(t *testing.T, d Directive) record {
			d.Artifacts[0].DownloadURL = "https://elsewhere.example/agent"
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged}
		},
		"digest does not match the directive": func(t *testing.T, d Directive) record {
			return record{Digest: "0000000000000000000000000000000000000000000000000000000000000000", Directive: d, Phase: PhaseStaged}
		},
		"signed for another device": func(t *testing.T, d Directive) record {
			d.DeviceID = "device-2"
			d = resign(t, d)
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged}
		},
		"no signature": func(t *testing.T, d Directive) record {
			d.DirectiveSignature = ""
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseStaged}
		},
		"swapped record signed by another key": func(t *testing.T, d Directive) record {
			d = resign(t, d)
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseSwapped}
		},
		"restart-requested record changed after signing": func(t *testing.T, d Directive) record {
			d.TargetVersion = "1.0.0"
			return record{Digest: digestOf(t, d), Directive: d, Phase: PhaseRestartRequested}
		},
	}
	for name, build := range cases {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: false}}
			engine, d, statePath := reconcileEngine(t, backend, now, "2.0.0")
			writeActiveRecord(t, engine, build(t, d))

			err := engine.Reconcile(context.Background())
			if err == nil {
				t.Error("reconcile accepted a state record that does not verify")
			}
			if n := backend.touched(); n != 0 {
				t.Errorf("backend acted %d times on a state record that does not verify", n)
			}
			if backend.setAside.Load() != 1 {
				t.Errorf("backend recovery files set aside %d times, want 1", backend.setAside.Load())
			}
			if _, err := os.Lstat(statePath); !os.IsNotExist(err) {
				t.Errorf("refused state record still in place (err=%v)", err)
			}
			if matches, _ := filepath.Glob(statePath + ".rejected-*"); len(matches) != 1 {
				t.Errorf("refused state record not kept aside for review: %v", matches)
			}
			if engine.Active() {
				t.Error("a refused state record left a rollback active")
			}
		})
	}
}

// TestReconcileActsOnStateRecordTheAgentVerified: a record the agent wrote
// for a directive it verified still recovers, even after the directive's
// expiry and with the target version now running.
func TestReconcileActsOnStateRecordTheAgentVerified(t *testing.T) {
	cases := map[string]struct {
		now     time.Time
		version string
		phase   Phase
		healthy bool
	}{
		"interrupted swap":                   {time.Date(2026, 8, 25, 12, 0, 30, 0, time.UTC), "2.0.0", PhaseStaged, false},
		"interrupted swap after expiry":      {time.Date(2026, 8, 26, 12, 0, 0, 0, time.UTC), "2.0.0", PhaseStaged, false},
		"unhealthy target after the restart": {time.Date(2026, 8, 25, 12, 5, 0, 0, time.UTC), "1.9.0", PhaseRestartRequested, false},
		"healthy target after the restart":   {time.Date(2026, 8, 25, 12, 5, 0, 0, time.UTC), "1.9.0", PhaseRestartRequested, true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			backend := &recordingBackend{fakeBackend: fakeBackend{healthy: tc.healthy}}
			engine, d, _ := reconcileEngine(t, backend, tc.now, tc.version)
			writeActiveRecord(t, engine, record{Digest: digestOf(t, d), Directive: d, Phase: tc.phase})
			if err := engine.Reconcile(context.Background()); err != nil {
				t.Fatalf("reconcile: %v", err)
			}
			if tc.healthy && backend.finalize.Load() != 1 {
				t.Error("healthy verified target was not finalized")
			}
			if !tc.healthy && backend.recover.Load() != 1 {
				t.Error("verified interrupted rollback was not recovered")
			}
			if backend.setAside.Load() != 0 {
				t.Error("a verified record had its recovery files set aside")
			}
			if engine.Active() {
				t.Error("rollback still active after reconciliation")
			}
		})
	}
}
