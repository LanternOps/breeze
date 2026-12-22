package promptidentity

import (
	"bytes"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func supportFixtureBlock(t *testing.T) *HeartbeatBlock {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(fixtureDir, "heartbeat-identity.support.json"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := DecodeBlock(raw)
	if err != nil || b == nil {
		t.Fatalf("decode support fixture: %v, %v", b, err)
	}
	return b
}

func TestBaseIdentityProtocolVersion(t *testing.T) {
	if ProtocolVersion != 1 {
		t.Fatalf("ProtocolVersion = %d, want 1", ProtocolVersion)
	}
}

func TestStore_PersistsSupportBlock(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir, nil, nil)
	b := supportFixtureBlock(t)
	if _, _, err := s.Apply(b); err != nil {
		t.Fatal(err)
	}
	want := b.Support
	if want == nil || want.Phone != "+1 555 0100" || want.Hours == nil || len(want.Hours.Days) != 5 {
		t.Fatalf("fixture support = %+v", want)
	}
	for _, st := range []*Store{s, openTest(t, dir, nil, nil)} {
		id, ok := st.Current()
		if !ok || !reflect.DeepEqual(id.Support, want) {
			t.Fatalf("support = %+v (ok=%v), want %+v", id.Support, ok, want)
		}
		if id.PartnerName != "Example IT Services" {
			t.Fatalf("identity lost: %+v", id)
		}
	}
}

func TestStore_IdentityWithoutSupportClearsIt(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir, nil, nil)
	b := supportFixtureBlock(t)
	if _, _, err := s.Apply(b); err != nil {
		t.Fatal(err)
	}
	nb := *b
	nb.Support = nil
	changed, _, err := s.Apply(&nb)
	if err != nil || !changed {
		t.Fatalf("apply without support: changed=%v err=%v", changed, err)
	}
	if id, _ := openTest(t, dir, nil, nil).Current(); id.Support != nil {
		t.Fatalf("support survived: %+v", id.Support)
	}
	// An absent block keeps everything.
	if _, _, err := s.Apply(b); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Apply(nil); err != nil {
		t.Fatal(err)
	}
	if id, _ := s.Current(); id.Support == nil {
		t.Fatal("absent block cleared support")
	}
}

func TestStore_WarnsOncePerInvalidSupportReason(t *testing.T) {
	var logs bytes.Buffer
	s := Open(t.TempDir(), Options{Log: slog.New(slog.NewTextHandler(&logs, nil))})
	b := supportFixtureBlock(t)
	badPhone := &SupportBlock{Phone: strings.Repeat("1", 51)}
	badEmail := &SupportBlock{Email: "invalid"}
	for _, support := range []*SupportBlock{badPhone, badPhone, badEmail, badPhone} {
		b.Support = support
		if _, _, err := s.Apply(b); err != nil {
			t.Fatal(err)
		}
	}
	for _, reason := range []string{"support phone too long", "support email has no @"} {
		if n := strings.Count(logs.String(), reason); n != 1 {
			t.Fatalf("logged %q %d times, want 1", reason, n)
		}
	}
}

func TestStore_RejectsOversizedSupportFields(t *testing.T) {
	days15 := make([]SupportDay, 15)
	for i := range days15 {
		days15[i] = SupportDay{Day: 1, Open: "08:00", Close: "17:00"}
	}
	ok := func() *SupportBlock {
		return &SupportBlock{Phone: "+1 555 0100", Email: "help@example.test",
			Hours: &SupportHours{Timezone: "America/Chicago", Days: []SupportDay{{Day: 1, Open: "08:00", Close: "17:00"}}}}
	}
	mut := map[string]func(*SupportBlock){
		"phone 51":    func(s *SupportBlock) { s.Phone = strings.Repeat("1", 51) },
		"email 256":   func(s *SupportBlock) { s.Email = strings.Repeat("a", 249) + "@b.test" },
		"email no @":  func(s *SupportBlock) { s.Email = "help.example.test" },
		"15 days":     func(s *SupportBlock) { s.Hours.Days = days15 },
		"open 25:00":  func(s *SupportBlock) { s.Hours.Days[0].Open = "25:00" },
		"close 17:60": func(s *SupportBlock) { s.Hours.Days[0].Close = "17:60" },
		"open 8:00":   func(s *SupportBlock) { s.Hours.Days[0].Open = "8:00" },
		"day 0":       func(s *SupportBlock) { s.Hours.Days[0].Day = 0 },
		"day 8":       func(s *SupportBlock) { s.Hours.Days[0].Day = 8 },
		"tz empty":    func(s *SupportBlock) { s.Hours.Timezone = "" },
		"tz 65":       func(s *SupportBlock) { s.Hours.Timezone = strings.Repeat("z", 65) },
	}
	if sb, err := sanitizeSupport(ok()); err != nil || sb == nil {
		t.Fatalf("valid support rejected: %v", err)
	}
	for name, m := range mut {
		t.Run(name, func(t *testing.T) {
			s := openTest(t, t.TempDir(), nil, nil)
			b := setBlock(scopeA, "Acme IT")
			b.Support = ok()
			m(b.Support)
			changed, _, err := s.Apply(b)
			if err != nil || !changed {
				t.Fatalf("identity must still apply: changed=%v err=%v", changed, err)
			}
			id, _ := s.Current()
			if id.PartnerName != "Acme IT" || id.Support != nil {
				t.Fatalf("want identity kept and support dropped, got %+v", id)
			}
		})
	}
}
