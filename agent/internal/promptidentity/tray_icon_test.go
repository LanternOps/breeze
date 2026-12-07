package promptidentity

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func trayIconBlock(scope string, data []byte) *HeartbeatBlock {
	b := setBlock(scope, "Example IT")
	b.TrayIcon = &TrayIconMeta{Sha256: shaHex(data), Bytes: len(data)}
	return b
}

func TestTrayIconCacheRestoresVerifiedBytes(t *testing.T) {
	dir := t.TempDir()
	png := fixturePNG(t)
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
	png := fixturePNG(t)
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
	if err := os.WriteFile(path, fixturePNG(t), 0o644); err != nil {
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
	png := fixturePNG(t)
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
