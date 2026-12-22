package updater

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// ErrRollbackJournalRejected is returned (wrapped) when a rollback journal
// does not match the verified directive and the agent's own component and
// backup paths. Nothing it names was copied or deleted; the journal was moved
// aside to <journal>.rejected-<time>.
var ErrRollbackJournalRejected = errors.New("rollback journal does not match the verified directive")

// rollbackRecoveryPaths names the old-set backup and the staged target copy
// of the component at index i of a swap: both sit beside the live file, in
// the directory the swap writes them to (prepareRollbackArtifacts), under a
// name derived from the directive.
func rollbackRecoveryPaths(livePath, token string, index int) (backupPath, newPath string) {
	base := filepath.Join(filepath.Dir(livePath), ".breeze-rollback-"+token+"-"+fmt.Sprint(index))
	return base + ".old", base + ".new"
}

func validDirectiveDigest(digest string) bool {
	if len(digest) != 64 {
		return false
	}
	_, err := hex.DecodeString(digest)
	return err == nil
}

// sameRollbackPathFor compares a journal path with the derived one as the
// same string, ignoring letter case on Windows only. Other spellings Windows
// resolves to the same file (short names, trailing dots or spaces, other
// separators, device prefixes) do not match: the journal must carry exactly
// the path the agent derives.
func sameRollbackPathFor(goos, a, b string) bool {
	if goos == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// rollbackRecoveryCopiesBackups reports whether recovering a journal in
// state copies backups over live files on goos, so that every backup must be
// checked first. A committed journal only cleans up. A Windows prepared
// journal copies nothing either: the detached helper has not run, so the
// live files are untouched and recovery only removes the derived names.
func rollbackRecoveryCopiesBackups(goos, state string) bool {
	switch state {
	case "committed":
		return false
	case "prepared":
		return goos != "windows"
	}
	return true
}

func rejectRollbackJournal(format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{ErrRollbackJournalRejected}, args...)...)
}

// verifyRollbackJournal checks a journal read back from disk against what
// the agent knows without it (see bindRollbackJournal).
func verifyRollbackJournal(journal rollbackSwapJournal, binding RollbackJournalBinding) error {
	_, err := bindRollbackJournal(runtime.GOOS, journal, binding)
	return err
}

// bindRollbackJournal checks a journal read back from disk against what the
// agent knows without it, comparing paths as goos does. The journal must
// belong to the verified directive (its ID and the digest of its signed
// bytes), name exactly the directive's components in its signed order, and
// name for each one the agent's own live path and the backup and staged
// paths the swap derives from it. It returns the journal to act on, with
// every path the agent's derived value: no path is taken from the journal.
func bindRollbackJournal(goos string, journal rollbackSwapJournal, binding RollbackJournalBinding) (rollbackSwapJournal, error) {
	if strings.TrimSpace(binding.DirectiveID) == "" || !validDirectiveDigest(binding.DirectiveDigest) || len(binding.ComponentPaths) == 0 || len(binding.Components) != len(binding.ComponentPaths) {
		return rollbackSwapJournal{}, fmt.Errorf("rollback journal binding is incomplete")
	}
	if journal.SchemaVersion != 1 {
		return rollbackSwapJournal{}, rejectRollbackJournal("unsupported schema %d", journal.SchemaVersion)
	}
	if journal.DirectiveID != binding.DirectiveID {
		return rollbackSwapJournal{}, rejectRollbackJournal("written for directive %q, not %q", journal.DirectiveID, binding.DirectiveID)
	}
	if journal.DirectiveDigest != binding.DirectiveDigest {
		return rollbackSwapJournal{}, rejectRollbackJournal("directive digest does not match")
	}
	switch journal.State {
	case "prepared", "swapping", "swapped", "committed":
	default:
		return rollbackSwapJournal{}, rejectRollbackJournal("unknown state %q", journal.State)
	}
	if journal.Next < 0 || journal.Next > len(journal.Artifacts) {
		return rollbackSwapJournal{}, rejectRollbackJournal("position %d out of range", journal.Next)
	}
	if len(journal.Artifacts) != len(binding.Components) {
		return rollbackSwapJournal{}, rejectRollbackJournal("names %d components, the directive has %d", len(journal.Artifacts), len(binding.Components))
	}
	token := rollbackPathToken(binding.DirectiveID)
	bound := journal
	bound.Artifacts = make([]rollbackSwapJournalEntry, len(journal.Artifacts))
	seen := make(map[RollbackComponent]struct{}, len(journal.Artifacts))
	for index, entry := range journal.Artifacts {
		if entry.Component != binding.Components[index] {
			return rollbackSwapJournal{}, rejectRollbackJournal("names %q at position %d, the directive has %q", entry.Component, index, binding.Components[index])
		}
		configured, ok := binding.ComponentPaths[entry.Component]
		if !ok || configured == "" {
			return rollbackSwapJournal{}, rejectRollbackJournal("component %q is not part of the directive", entry.Component)
		}
		if _, dup := seen[entry.Component]; dup {
			return rollbackSwapJournal{}, rejectRollbackJournal("component %q appears twice", entry.Component)
		}
		seen[entry.Component] = struct{}{}
		livePath, err := filepath.Abs(configured)
		if err != nil {
			return rollbackSwapJournal{}, err
		}
		if !sameRollbackPathFor(goos, entry.LivePath, livePath) {
			return rollbackSwapJournal{}, rejectRollbackJournal("live path for %s is not the agent's own component path", entry.Component)
		}
		backupPath, newPath := rollbackRecoveryPaths(livePath, token, index)
		if !sameRollbackPathFor(goos, entry.BackupPath, backupPath) || !sameRollbackPathFor(goos, entry.NewPath, newPath) {
			return rollbackSwapJournal{}, rejectRollbackJournal("recovery path for %s is outside the agent's backup location", entry.Component)
		}
		bound.Artifacts[index] = rollbackSwapJournalEntry{Component: entry.Component, LivePath: livePath, BackupPath: backupPath, NewPath: newPath}
	}
	return bound, nil
}

// openRollbackBackup opens the old-set backup only when it is the agent's
// own regular file with one name (agentfile.Open): never through a link at
// its final component. A missing backup is reported as is. The caller reads
// the backup through the returned handle, the one that was checked.
func openRollbackBackup(index int, path string) (*os.File, os.FileInfo, error) {
	f, info, err := agentfile.Open(path)
	if err == nil {
		return f, info, nil
	}
	if errors.Is(err, agentfile.ErrRefused) {
		return nil, nil, rejectRollbackJournal("backup %d: %v", index, err)
	}
	return nil, nil, fmt.Errorf("rollback backup %d unavailable: %w", index, err)
}

// checkRollbackBackupFile checks a backup without reading it.
func checkRollbackBackupFile(index int, path string) error {
	f, _, err := openRollbackBackup(index, path)
	if err != nil {
		return err
	}
	return f.Close()
}

// rollbackBackupDigests returns the SHA-256 of each backup the journal
// names, read through the handle that was checked. The Windows helper copies
// a backup only when the bytes it reads still have this digest.
func rollbackBackupDigests(journal rollbackSwapJournal) ([]string, error) {
	digests := make([]string, 0, len(journal.Artifacts))
	for index, entry := range journal.Artifacts {
		f, _, err := openRollbackBackup(index, entry.BackupPath)
		if err != nil {
			return nil, err
		}
		sum := sha256.New()
		_, err = io.Copy(sum, f)
		_ = f.Close()
		if err != nil {
			return nil, fmt.Errorf("read rollback backup %d: %w", index, err)
		}
		digests = append(digests, hex.EncodeToString(sum.Sum(nil)))
	}
	return digests, nil
}

// SetAsideRollbackJournal moves a journal to <journal>.rejected-<time>, kept
// for review and never read again; only the newest agentfile.SetAsideKeep
// such copies are kept. A missing journal is not an error.
func SetAsideRollbackJournal(journalPath string) error {
	if _, err := os.Lstat(journalPath); os.IsNotExist(err) {
		return nil
	}
	moved := journalPath + agentfile.SetAsideSuffix + time.Now().UTC().Format("20060102T150405.000000000Z")
	if err := replaceRollbackFile(journalPath, moved); err != nil {
		return fmt.Errorf("set aside rollback journal: %w", err)
	}
	if err := syncRollbackDir(journalPath); err != nil {
		return err
	}
	// Keep only the newest few; best effort, retried at the next set-aside.
	_ = agentfile.PruneSetAside(journalPath)
	return nil
}

// loadBoundRollbackJournal reads the journal and returns it only when it
// verifies against binding. A journal that does not qualify as the agent's
// own file (agentfile.ErrRefused), does not parse, or does not verify is set
// aside and an error wrapping ErrRollbackJournalRejected is returned; a
// missing journal returns an error matching os.IsNotExist. Any other read
// failure is returned as is and the journal stays in place for a retry.
func loadBoundRollbackJournal(journalPath string, binding RollbackJournalBinding) (rollbackSwapJournal, error) {
	journal, err := readRollbackJournal(journalPath)
	if err != nil {
		if os.IsNotExist(err) {
			return rollbackSwapJournal{}, err
		}
		if errors.Is(err, agentfile.ErrRefused) {
			err = rejectRollbackJournal("%v", err)
		} else if !errors.Is(err, ErrRollbackJournalRejected) {
			return rollbackSwapJournal{}, fmt.Errorf("read rollback journal: %w", err)
		}
	} else {
		journal, err = bindRollbackJournal(runtime.GOOS, journal, binding)
	}
	if err == nil {
		return journal, nil
	}
	if !errors.Is(err, ErrRollbackJournalRejected) {
		return rollbackSwapJournal{}, err
	}
	if aerr := SetAsideRollbackJournal(journalPath); aerr != nil {
		return rollbackSwapJournal{}, fmt.Errorf("%w (and it could not be set aside: %v)", err, aerr)
	}
	return rollbackSwapJournal{}, fmt.Errorf("%w; nothing was copied or deleted and the journal was set aside", err)
}

// CommitRollbackSwap makes a health-verified target set permanent and removes
// the retained old-set recovery material named by a journal bound to the
// verified directive.
func CommitRollbackSwap(journalPath string, binding RollbackJournalBinding) error {
	journal, err := loadBoundRollbackJournal(journalPath, binding)
	if err != nil {
		return err
	}
	if journal.State != "swapped" {
		return fmt.Errorf("rollback journal is not ready to commit")
	}
	journal.State = "committed"
	if err := writeRollbackJournal(journalPath, journal); err != nil {
		return err
	}
	for _, entry := range journal.Artifacts {
		_ = os.Remove(entry.BackupPath)
		_ = os.Remove(entry.NewPath)
	}
	if err := os.Remove(journalPath); err != nil {
		return err
	}
	return syncRollbackDir(journalPath)
}

// RecoverRollbackSwap deterministically resolves an interrupted journal to a
// complete set: committed journals retain the target set; all earlier states
// restore every old component before removing recovery material. Only a
// journal bound to the verified directive is acted on.
func RecoverRollbackSwap(journalPath string, binding RollbackJournalBinding) error {
	journal, err := loadBoundRollbackJournal(journalPath, binding)
	if err != nil {
		return err
	}
	if rollbackRecoveryCopiesBackups(runtime.GOOS, journal.State) {
		// Check every backup before the first copy, so a refused one never
		// leaves a partly restored set.
		for index, entry := range journal.Artifacts {
			if err := checkRollbackBackupFile(index, entry.BackupPath); err != nil {
				if !errors.Is(err, ErrRollbackJournalRejected) {
					return err
				}
				if aerr := SetAsideRollbackJournal(journalPath); aerr != nil {
					return fmt.Errorf("%w (and it could not be set aside: %v)", err, aerr)
				}
				return fmt.Errorf("%w; nothing was copied or deleted and the journal was set aside", err)
			}
		}
	}
	return recoverRollbackSwapPlatform(journalPath, journal)
}

// readRollbackJournal reads the journal only when it is the agent's own
// regular file with one name (agentfile.Open). A missing journal returns an
// error matching os.IsNotExist, one that does not qualify an error wrapping
// agentfile.ErrRefused, and content that is not a journal an error wrapping
// ErrRollbackJournalRejected; the caller sets those aside. Any other error
// is a read failure.
func readRollbackJournal(journalPath string) (rollbackSwapJournal, error) {
	payload, err := agentfile.ReadFile(journalPath)
	if err != nil {
		return rollbackSwapJournal{}, err
	}
	var journal rollbackSwapJournal
	if err := json.Unmarshal(payload, &journal); err != nil {
		return rollbackSwapJournal{}, rejectRollbackJournal("decode: %v", err)
	}
	if journal.SchemaVersion != 1 || strings.TrimSpace(journal.DirectiveID) == "" || len(journal.Artifacts) == 0 {
		return rollbackSwapJournal{}, rejectRollbackJournal("not a rollback journal")
	}
	return journal, nil
}

// recoverRollbackSwapInline applies a verified journal in this process.
func recoverRollbackSwapInline(journalPath string, journal rollbackSwapJournal) error {
	if journal.State != "committed" {
		for index, entry := range journal.Artifacts {
			// Checked and copied through one handle: the bytes copied are
			// those of the file that passed the check.
			backup, backupInfo, err := openRollbackBackup(index, entry.BackupPath)
			if err != nil {
				return err
			}
			recoveryPath := entry.LivePath + ".breeze-recover-" + rollbackPathToken(journal.DirectiveID)
			_ = os.Remove(recoveryPath)
			err = copyRollbackHandle(backup, recoveryPath, backupInfo.Mode())
			_ = backup.Close()
			if err != nil {
				return err
			}
			if err := replaceRollbackFile(recoveryPath, entry.LivePath); err != nil {
				return err
			}
			if err := syncRollbackDir(entry.LivePath); err != nil {
				return err
			}
		}
	}
	for _, entry := range journal.Artifacts {
		_ = os.Remove(entry.BackupPath)
		_ = os.Remove(entry.NewPath)
	}
	if err := os.Remove(journalPath); err != nil {
		return err
	}
	return syncRollbackDir(journalPath)
}
