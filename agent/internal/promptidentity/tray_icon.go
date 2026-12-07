package promptidentity

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const (
	TrayIconVersion  = 1
	MaxTrayIconBytes = 65_536
	MinTrayIconSide  = 64
	MaxTrayIconSide  = 1024
	TrayIconFile     = "tray.bin"
)

// ErrTrayIconMetadataWrite marks a verified icon that is active in memory
// and on disk while its identity.json update is pending.
var ErrTrayIconMetadataWrite = errors.New("promptidentity: tray icon metadata pending")

var ErrStaleTrayIcon = errors.New("promptidentity: tray icon announcement changed")

type TrayIconMeta struct {
	Sha256 string `json:"sha256"`
	Bytes  int    `json:"bytes"`
}

// UnmarshalJSON isolates a malformed additive field so a new MSP identity
// can still take effect. A zero descriptor is handled as an invalid claim.
func (m *TrayIconMeta) UnmarshalJSON(data []byte) error {
	type descriptor TrayIconMeta
	var parsed descriptor
	if err := json.Unmarshal(data, &parsed); err != nil {
		*m = TrayIconMeta{}
	} else {
		*m = TrayIconMeta(parsed)
	}
	return nil
}

func (m *TrayIconMeta) valid() bool {
	return m != nil && m.Bytes > 0 && m.Bytes <= MaxTrayIconBytes && sha256RE.MatchString(m.Sha256)
}

type TrayIcon struct {
	Sha256 string
	Data   []byte
}

// Verified checks the encoded size, PNG dimensions and digest before storage or delivery.
func (icon *TrayIcon) Verified() bool {
	// The 8-byte signature and complete 13-byte IHDR (length, type, data,
	// CRC) occupy 33 bytes. Read dimensions before any pixel decoding.
	if icon == nil || len(icon.Data) < 33 || len(icon.Data) > MaxTrayIconBytes || sniffLogoMime(icon.Data) != "image/png" {
		return false
	}
	if binary.BigEndian.Uint32(icon.Data[8:12]) != 13 || string(icon.Data[12:16]) != "IHDR" {
		return false
	}
	width := binary.BigEndian.Uint32(icon.Data[16:20])
	height := binary.BigEndian.Uint32(icon.Data[20:24])
	if width != height || width < MinTrayIconSide || width > MaxTrayIconSide {
		return false
	}
	sum := sha256.Sum256(icon.Data)
	return hex.EncodeToString(sum[:]) == icon.Sha256
}

// loadTrayIcon reads only bounded bytes covered by this scope's stored metadata.
func (s *Store) loadTrayIcon() {
	id := s.cur
	if !id.TrayIcon.valid() {
		id.TrayIcon = nil
		id.StoredTrayIcon = nil
		return
	}
	if id.StoredTrayIcon == nil {
		return
	}
	data, err := readTrayIconFile(filepath.Join(s.dir, TrayIconFile))
	stored := id.StoredTrayIcon
	icon := &TrayIcon{Sha256: stored.Sha256, Data: data}
	if err != nil || len(data) != stored.Bytes || !icon.Verified() {
		id.StoredTrayIcon = nil
		s.log.Warn("stored tray icon failed verification; waiting for a verified download")
		return
	}
	s.trayIcon = data
}

func readTrayIconFile(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return io.ReadAll(io.LimitReader(f, MaxTrayIconBytes+1))
}

func (s *Store) NeedsTrayIcon() (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cur == nil || s.cur.TrayIcon == nil || sameMeta(s.cur.TrayIcon, s.cur.StoredTrayIcon) {
		return "", false
	}
	return s.cur.TrayIcon.Sha256, true
}

// FetchTrayIcon replaces the previous verified icon only while the scope and
// announcement that requested the download are current.
func (s *Store) FetchTrayIcon(ctx context.Context, sha string) error {
	s.mu.Lock()
	if s.cur == nil || s.cur.TrayIcon == nil || s.cur.TrayIcon.Sha256 != sha {
		s.mu.Unlock()
		return ErrStaleTrayIcon
	}
	want, scope := *s.cur.TrayIcon, s.cur.ScopeID
	s.mu.Unlock()

	if s.opts.FetchTrayIcon == nil {
		return errors.New("promptidentity: no tray icon fetcher")
	}
	data, err := s.opts.FetchTrayIcon(ctx, sha)
	if err != nil {
		return fmt.Errorf("promptidentity: fetch tray icon: %w", err)
	}
	icon := TrayIcon{Sha256: sha, Data: data}
	if len(data) != want.Bytes || !icon.Verified() {
		return errors.New("promptidentity: fetched tray icon failed verification")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cur == nil || s.cur.ScopeID != scope || !sameMeta(s.cur.TrayIcon, &want) {
		return ErrStaleTrayIcon
	}
	if err := s.prepDirLocked(); err != nil {
		return err
	}
	if err := s.opts.writeFile(filepath.Join(s.dir, TrayIconFile), data); err != nil {
		return fmt.Errorf("promptidentity: write tray icon: %w", err)
	}
	s.cur.StoredTrayIcon = &want
	s.trayIcon = append([]byte(nil), data...)
	if err := s.saveLocked(false); err != nil {
		return fmt.Errorf("%w: %w", ErrTrayIconMetadataWrite, err)
	}
	return nil
}
