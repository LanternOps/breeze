package backup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestSeedSeriesWindowFit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := newSeriesServer(t, 5)
		large := settledFile(t, s.root, "large", strings.Repeat("x", 4096))
		// Two small PUTs per dispatch, then at most three dedicated
		// windows for the file that needs an hour in a 20-second window.
		const maxSlices = 3 + 3
		for i := 1; i <= maxSlices; i++ {
			wire := s.slice(t, 2, "timed", "")
			if len(wire.Files) != min(2*i, 5) || s.writes["large.gz"] != 0 {
				t.Fatalf("slice %d: %v %+v", i, s.writes, wire.Files)
			}
			if len(wire.Coverage.Outstanding) > 0 {
				if i != maxSlices || !reflect.DeepEqual(wire.Coverage.Outstanding, []SeedOutstanding{{Path: large, Reason: "too_large_for_session"}}) {
					t.Fatalf("slice %d: %+v", i, wire.Coverage.Outstanding)
				}
				s.once(t, 5)
				return
			}
			time.Sleep(24 * time.Hour)
		}
		t.Fatalf("not settled within %d slices", maxSlices)
	})
}

func (s *seriesServer) deferred(data []byte) bool {
	var result struct {
		SeedOrdinal, SeedBaseEpoch *int
		SeedSeriesID               *string
		SeedStopReason             string
		SeedCoverageKind           json.RawMessage
	}
	return json.Unmarshal(data, &result) == nil && result.SeedCoverageKind == nil && result.SeedStopReason == "deferred_for_update" &&
		sameSeedSeries(result.SeedSeriesID, s.next.SeriesID) && result.SeedOrdinal != nil && *result.SeedOrdinal == s.next.Ordinal &&
		result.SeedBaseEpoch != nil && *result.SeedBaseEpoch == s.next.BaseEpoch
}

func TestSeedSeriesUpdate(t *testing.T) {
	s := newSeriesServer(t, 4)
	s.slice(t, 2, "", "")
	before := s.next
	// Heartbeat gates this dispatch before helper spawn. TestSeedUpdateEcho
	// verifies the real forwarding result against this same fixture.
	data, err := os.ReadFile(filepath.Join("testdata", "seed-update.json"))
	if err != nil || !s.deferred(data) || !reflect.DeepEqual(before, s.next) {
		t.Fatalf("deferral changed dispatch: %v %+v", err, s.next)
	}
	if wire := s.slice(t, 2, "", ""); wire.Size != 10 || wire.Coverage.Ordinal != 2 || s.next.BaseEpoch != 2 {
		t.Fatal("failed continuation")
	}
	s.once(t, 4)
}

func TestSeedSeriesRejectPublish(t *testing.T) {
	s := newSeriesServer(t, 4)
	s.slice(t, 2, "", "")
	job, err := s.run(t, 2, "")
	if err != nil {
		t.Fatal(err)
	}
	for name, alter := range map[string]func(*SeedResult){
		"update":           func(r *SeedResult) { r.StopReason = "deferred_for_update" },
		"reboot":           func(r *SeedResult) { r.StopReason = "deferred_for_reboot" },
		"missing stop":     func(r *SeedResult) { r.StopReason = "" },
		"missing coverage": func(r *SeedResult) { r.Coverage = nil },
		"missing start":    func(r *SeedResult) { r.Coverage.CaptureStartedAt = time.Time{} },
		"missing end":      func(r *SeedResult) { r.Coverage.CaptureEndedAt = time.Time{} },
		"backwards":        func(r *SeedResult) { r.Coverage.CaptureStartedAt = time.Now().Add(48 * time.Hour) },
		"negative count":   func(r *SeedResult) { r.UnknownSubtrees = -1 },
		"base count":       func(r *SeedResult) { r.Outcomes.Carried-- },
	} {
		bad := *job
		result := *job.SeedResult
		coverage := *result.Coverage
		result.Coverage = &coverage
		bad.SeedResult = &result
		alter(&result)
		if s.promote(t, &bad) != nil {
			t.Fatal("accepted", name)
		}
	}
	statement := decodeAttestation(t, job)
	statement.ParentSnapshotID = nil
	original := job.Attestation.Statement
	job.Attestation.Statement, err = EncodeAttestationStatement(statement)
	if err != nil {
		t.Fatal(err)
	}
	if s.promote(t, job) != nil {
		t.Fatal("accepted missing parent")
	}
	job.Attestation.Statement = original
	if s.promote(t, job) == nil {
		t.Fatal("rejected valid publication")
	}
}
