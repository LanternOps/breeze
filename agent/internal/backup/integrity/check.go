package integrity

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

var (
	// ErrIntegrityMismatch: attested mode, and the bytes differ from their
	// attested size or SHA-256 (a control object or a manifest entry).
	ErrIntegrityMismatch = errors.New("backup integrity: object differs from its attestation")
	// ErrMissingChecksum: attested mode, and the manifest entry carries no
	// SHA-256 to check the object against.
	ErrMissingChecksum = errors.New("backup integrity: manifest entry has no checksum")
	// ErrSizeMismatch / ErrChecksumMismatch: without an attestation, the
	// bytes differ from the manifest entry (the checks restores always ran).
	ErrSizeMismatch     = errors.New("backup integrity: size differs from the manifest")
	ErrChecksumMismatch = errors.New("backup integrity: checksum differs from the manifest")
)

// Stored is what a manifest entry says about an object's stored bytes.
type Stored struct {
	Size     int64
	SHA256   string
	Volatile bool
	// WrapReader optionally observes bytes while hashing.
	WrapReader func(io.Reader) io.Reader `json:"-"`
}

// InexactSizeAllowance is how far an object may pass the recorded size of a
// Volatile entry, which need not match. A local store used to cut every object
// at 2 GiB, so none that far over ever came back whole from it.
const InexactSizeAllowance = 2 << 30

// DownloadLimit is the most bytes the object may have: exactly want.Size where
// CheckStoredBytes refuses any other size. An overflow is negative: no limit.
func (want Stored) DownloadLimit(e *Expectation) int64 {
	size := max(want.Size, 0)
	if want.Volatile && !e.Attested() {
		return size + InexactSizeAllowance
	}
	return size
}

// CheckResult is a passed check. Warning is non-empty when the bytes differ
// from a Volatile entry outside attested mode; SizeOnly when the entry had no
// checksum and only its size could be checked (outside attested mode).
type CheckResult struct {
	Warning  string
	SizeOnly bool
}

// CheckStoredBytes checks the file at staged against want.
//
// Attested mode: size and SHA-256 must both match, and an entry without a
// SHA-256 fails with ErrMissingChecksum. Volatile never waives the check: a
// Volatile entry's digest is the digest of the bytes its upload stored.
//
// Otherwise (no expectation, override or informational mode) the earlier
// rules apply unchanged: a Volatile mismatch is a warning, an entry without a
// checksum is checked by size only.
func CheckStoredBytes(staged string, want Stored, e *Expectation) (CheckResult, error) {
	info, err := os.Stat(staged)
	if err != nil {
		return CheckResult{}, fmt.Errorf("stat restored object: %w", err)
	}
	return checkStored(info.Size(), func() (string, error) { return fileSHA256(staged, want.WrapReader) }, want, e)
}

// checkStored holds the rules of CheckStoredBytes for bytes of the given
// size, wherever they are; digest returns their SHA-256.
func checkStored(size int64, digest func() (string, error), want Stored, e *Expectation) (CheckResult, error) {
	if e.Attested() {
		if want.SHA256 == "" {
			return CheckResult{}, ErrMissingChecksum
		}
		if size != want.Size {
			return CheckResult{}, fmt.Errorf("%w: size %d, attested manifest says %d", ErrIntegrityMismatch, size, want.Size)
		}
		got, err := digest()
		if err != nil {
			return CheckResult{}, err
		}
		if !strings.EqualFold(got, want.SHA256) {
			return CheckResult{}, fmt.Errorf("%w: SHA-256 differs from the attested manifest", ErrIntegrityMismatch)
		}
		return CheckResult{}, nil
	}

	var res CheckResult
	if size != want.Size {
		if !want.Volatile {
			return CheckResult{}, fmt.Errorf("%w: manifest %d, restored %d", ErrSizeMismatch, want.Size, size)
		}
		res.Warning = fmt.Sprintf("size differs from manifest (manifest %d, restored %d) — file was volatile during backup", want.Size, size)
	}
	if want.SHA256 == "" {
		res.SizeOnly = true
		return res, nil
	}
	got, err := digest()
	if err != nil {
		return CheckResult{}, err
	}
	if !strings.EqualFold(got, want.SHA256) {
		if !want.Volatile {
			return CheckResult{}, fmt.Errorf("%w (manifest %s)", ErrChecksumMismatch, want.SHA256)
		}
		if res.Warning == "" {
			res.Warning = fmt.Sprintf("checksum differs from manifest (manifest %s) — file was volatile during backup", want.SHA256)
		}
	}
	return res, nil
}

// Retryable reports whether err says the bytes a source returned differ from
// what they should be, so the same object read from another source (primary
// storage instead of a vault copy) may still pass.
func Retryable(err error) bool {
	return errors.Is(err, ErrIntegrityMismatch) || errors.Is(err, ErrChecksumMismatch) || errors.Is(err, ErrSizeMismatch)
}

// FailureCode is the stable result code for a failed check.
func FailureCode(err error) string {
	switch {
	case errors.Is(err, ErrMissingChecksum):
		return "missing_checksum"
	case errors.Is(err, ErrIntegrityMismatch):
		return "integrity_mismatch"
	case errors.Is(err, ErrChecksumMismatch):
		return "checksum_mismatch"
	case errors.Is(err, ErrSizeMismatch):
		return "size_mismatch"
	case errors.Is(err, ErrObjectNotAttested):
		return "not_attested"
	default:
		return ""
	}
}

// DigestBytes returns the lowercase-hex SHA-256 of b.
func DigestBytes(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// FileSHA256 returns the lowercase-hex SHA-256 of the file at p.
func FileSHA256(p string) (string, error) { return fileSHA256(p, nil) }

func fileSHA256(p string, wrap func(io.Reader) io.Reader) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", fmt.Errorf("open restored object: %w", err)
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	var src io.Reader = f
	if wrap != nil {
		src = wrap(src)
	}
	if _, err := io.Copy(h, src); err != nil {
		return "", fmt.Errorf("hash restored object: %w", err)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
