package promptidentity

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"os"
	"path/filepath"
	"testing"
)

func trayFixtureBytes(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(fixtureDir, "..", "prompt-host", "v3", "branding_sync.tray_icon.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ TrayIcon TrayIcon }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture.TrayIcon.Data
}

func TestTrayIconVerifiedUsesBoundedSquareIHDR(t *testing.T) {
	data := trayFixtureBytes(t)
	dimensions := func(w, h uint32) []byte {
		b := bytes.Clone(data)
		binary.BigEndian.PutUint32(b[16:20], w)
		binary.BigEndian.PutUint32(b[20:24], h)
		binary.BigEndian.PutUint32(b[29:33], crc32.ChecksumIEEE(b[12:29]))
		return b
	}
	wrongLength, wrongType := bytes.Clone(data), bytes.Clone(data)
	binary.BigEndian.PutUint32(wrongLength[8:12], 12)
	copy(wrongType[12:16], "IDAT")
	for _, tc := range []struct {
		name  string
		bytes []byte
		want  bool
	}{
		{"64 square", data, true},
		{"1024 square", dimensions(1024, 1024), true},
		{"short side", dimensions(63, 63), false},
		{"large side", dimensions(1025, 1025), false},
		{"large unsigned dimensions", dimensions(0xffffffff, 0xffffffff), false},
		{"rectangle", dimensions(64, 65), false},
		{"signature only", data[:8], false},
		{"truncated first chunk", data[:32], false},
		{"first chunk length", wrongLength, false},
		{"first chunk type", wrongType, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			icon := TrayIcon{Data: tc.bytes, Sha256: shaHex(tc.bytes)}
			if got := icon.Verified(); got != tc.want {
				t.Fatalf("Verified() = %v, want %v", got, tc.want)
			}
		})
	}
}

func trayIconBlock(scope string, data []byte) *HeartbeatBlock {
	b := setBlock(scope, "Example IT")
	b.TrayIcon = &TrayIconMeta{Sha256: shaHex(data), Bytes: len(data)}
	return b
}

func TestTrayIconCacheRestoresVerifiedBytes(t *testing.T) {
	dir := t.TempDir()
	png := trayFixtureBytes(t)
	f := &fakeFetcher{data: map[string][]byte{shaHex(png): png}}
	s := Open(dir, Options{FetchTrayIcon: f.fetch})
	if _, _, err := s.Apply(trayIconBlock(scopeA, png)); err != nil {
		t.Fatal(err)
	}
	if err := s.FetchTrayIcon(t.Context(), shaHex(png)); err != nil {
		t.Fatal(err)
	}
	next := append(bytes.Clone(png), 1)
	if _, _, err := s.Apply(trayIconBlock(scopeA, next)); err != nil {
		t.Fatal(err)
	}
	f.err = errors.New("offline")
	if err := s.FetchTrayIcon(t.Context(), shaHex(next)); !errors.Is(err, f.err) {
		t.Fatalf("fetch err = %v", err)
	}
	s = Open(dir, Options{})
	id, _ := s.Current()
	if id.TrayIcon == nil || id.TrayIcon.Sha256 != shaHex(png) || !bytes.Equal(id.TrayIcon.Data, png) {
		t.Fatalf("cached tray icon = %+v", id.TrayIcon)
	}
	if sha, need := s.NeedsTrayIcon(); sha != shaHex(next) || !need {
		t.Fatalf("pending download = %q, %v", sha, need)
	}
	if err := os.WriteFile(filepath.Join(dir, DirName, TrayIconFile), next, 0o644); err != nil {
		t.Fatal(err)
	}
	if id, _ := Open(dir, Options{}).Current(); id.TrayIcon != nil {
		t.Fatal("cache accepted bytes with a different digest")
	}
}

func TestTrayIconFetchChecksScopeBeforeWriting(t *testing.T) {
	dir := t.TempDir()
	png := trayFixtureBytes(t)
	entered, finish := make(chan struct{}), make(chan struct{})
	s := Open(dir, Options{FetchTrayIcon: func(context.Context, string) ([]byte, error) {
		close(entered)
		<-finish
		return png, nil
	}})
	if _, _, err := s.Apply(trayIconBlock(scopeA, png)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.FetchTrayIcon(t.Context(), shaHex(png)) }()
	<-entered
	_, _, err := s.Apply(trayIconBlock(scopeB, png))
	close(finish)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrStaleTrayIcon) {
		t.Fatalf("stale fetch err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, DirName, TrayIconFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale write = %v", err)
	}
}

func TestTrayIconRemovalCleansOrphanOnIdenticalHeartbeat(t *testing.T) {
	dir := t.TempDir()
	block := setBlock(scopeA, "Example IT")
	s := Open(dir, Options{})
	if _, _, err := s.Apply(block); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, DirName, TrayIconFile)
	if err := os.WriteFile(path, trayFixtureBytes(t), 0o644); err != nil {
		t.Fatal(err)
	}
	s = Open(dir, Options{})
	if _, _, err := s.Apply(block); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphan tray icon: %v", err)
	}
}

func TestTrayIconMalformedAnnouncementKeepsIdentityAndHonorsScopeChange(t *testing.T) {
	dir := t.TempDir()
	png := trayFixtureBytes(t)
	f := &fakeFetcher{data: map[string][]byte{shaHex(png): png}}
	s := Open(dir, Options{FetchTrayIcon: f.fetch})
	if _, _, err := s.Apply(trayIconBlock(scopeA, png)); err != nil {
		t.Fatal(err)
	}
	if err := s.FetchTrayIcon(t.Context(), shaHex(png)); err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{scopeA, scopeB} {
		b, err := DecodeBlock([]byte(`{"state":"set","scopeId":"` + scope + `","partnerName":"Updated IT","trayIcon":{"sha256":0}}`))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := s.Apply(b); err != nil {
			t.Fatal(err)
		}
		id, _ := s.Current()
		if id.ScopeID != scope || id.PartnerName != "Updated IT" || (id.TrayIcon != nil) != (scope == scopeA) {
			t.Fatalf("identity %+v", id)
		}
	}
}
