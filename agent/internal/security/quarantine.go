package security

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/obfuscate"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// Quarantine neutralizes: a quarantined file is XOR-0x5A encoded (the same
// trivial transform internal/obfuscate uses for the shipped signature table) and
// written as <name>-<unixnano>.bqz beside a .bqz.json manifest. A plain rename —
// what this replaced — leaves live malware on disk, which a second AV product
// rescans and re-alerts on forever, and which an EDR may then delete out from
// under us. XOR is not security: it is an AV-recognition break plus an exact,
// reversible transform. #6263 W01 / spec D6.

const (
	quarantinePayloadExt  = ".bqz"
	quarantineManifestExt = ".bqz.json"
	// quarantineManifestVersion is what this agent writes. v2 (#6263 W02)
	// adds ruleName/ruleSetId; readers accept every version in
	// supportedManifestVersions.
	quarantineManifestVersion = 2
)

// ownQuarantineDir is the agent's own quarantine folder. A test may name another.
var ownQuarantineDir = DefaultQuarantineDir

// Set by a test, these run at the point they name.
var testHookBeforeOriginalRemoved, testHookBeforeRestoredName, testHookBeforeManifestRemoved func()

func testPoint(hook func()) {
	if hook != nil {
		hook()
	}
}

var supportedManifestVersions = map[int]struct{}{1: {}, 2: {}}

// QuarantineManifest records what a .bqz payload used to be, so restore is
// exact and the operator UI can show what got quarantined without decoding
// the payload.
type QuarantineManifest struct {
	V             int    `json:"v"`
	OriginalPath  string `json:"originalPath"`
	SHA256        string `json:"sha256"`
	Name          string `json:"name"`
	Type          string `json:"type"`
	Severity      string `json:"severity"`
	QuarantinedAt string `json:"quarantinedAt"`
	// v2: the YARA rule that triggered the quarantine (empty for a legacy
	// signature hit or a manual quarantine).
	RuleName  string `json:"ruleName,omitempty"`
	RuleSetID string `json:"ruleSetId,omitempty"`
	fileRights
}

// fileRights is the mode and the owner of a file on macOS and Linux. Absent
// from the manifest on Windows, where a restored file takes the access list
// of its folder, and from a manifest written before 0.134.0.
type fileRights struct {
	// Mode holds the permission, set-ID and sticky bits of os.FileMode.
	Mode *uint32 `json:"mode,omitempty"`
	UID  *uint32 `json:"uid,omitempty"`
	GID  *uint32 `json:"gid,omitempty"`
}

// encodeStream copies src -> dst XOR-ing every byte, in 64 KiB chunks so a
// multi-gigabyte file never lands in memory, hashing the ORIGINAL
// (pre-XOR) bytes as it goes and returning that digest.
func encodeStream(dst io.Writer, src io.Reader) (string, error) {
	hasher := sha256.New()
	buf := make([]byte, 64*1024)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return "", err
			}
			encoded := obfuscate.DecodeBytes(chunk) // XOR is its own inverse
			if _, err := dst.Write(encoded); err != nil {
				return "", err
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				break
			}
			return "", readErr
		}
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

// decodeStream is the inverse of encodeStream: it XOR-decodes src (the
// on-disk .bqz payload) into dst and returns the sha256 of the DECODED
// (original) bytes, for verification against the manifest. Unlike
// encodeStream, the hash here must be computed on the OUTPUT, since the
// input is the encoded payload, not the plaintext.
func decodeStream(dst io.Writer, src io.Reader) (string, error) {
	hasher := sha256.New()
	buf := make([]byte, 64*1024)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			decoded := obfuscate.DecodeBytes(buf[:n]) // XOR is its own inverse
			if _, err := hasher.Write(decoded); err != nil {
				return "", err
			}
			if _, err := dst.Write(decoded); err != nil {
				return "", err
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				break
			}
			return "", readErr
		}
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

// QuarantineThreat neutralizes a detected threat file: it is copied through
// the XOR-0x5A transform into `<quarantineDir>/<base>-<unixnano>.bqz`, a
// manifest recording the original path, mode, owner and plaintext digest is
// written beside it, and the original file is removed. Returns the .bqz
// payload path.
//
// The file is read and removed through its folder, held open
// (tools.OpenPlainFolder): a path that leads through a link, or a file that is
// replaced meanwhile, is refused and left alone. The folder of a cloud service
// on Windows is an ordinary folder here.
func QuarantineThreat(threat Threat, quarantineDir string) (string, error) {
	if threat.Path == "" {
		return "", fmt.Errorf("threat path is empty")
	}
	if quarantineDir == "" {
		return "", fmt.Errorf("quarantine directory is required")
	}

	folder, src, info, err := openThreatFile("quarantine", threat.Path)
	if err != nil {
		return "", fmt.Errorf("failed to quarantine threat: %w", err)
	}
	defer folder.Close()
	defer func() { _ = src.Close() }()

	if err := os.MkdirAll(quarantineDir, 0o700); err != nil {
		return "", fmt.Errorf("failed to create quarantine directory: %w", err)
	}

	base := shortBase(filepath.Base(threat.Path))
	dest := filepath.Join(quarantineDir, fmt.Sprintf("%s-%d%s", base, time.Now().UnixNano(), quarantinePayloadExt))

	manifestPath := dest + ".json"
	// Undoes the copy after an error: the file is still at its place then.
	discard := func() {
		for _, path := range []string{dest, manifestPath} {
			if rmErr := os.Remove(path); rmErr != nil && !os.IsNotExist(rmErr) {
				log.Warn("failed to clean up partial quarantine entry", "path", path, "error", rmErr.Error())
			}
		}
	}

	sha, err := writeQuarantinePayload(dest, src)
	if err != nil {
		return "", fmt.Errorf("failed to quarantine threat: %w", err)
	}

	manifest := QuarantineManifest{
		V:             quarantineManifestVersion,
		OriginalPath:  threat.Path,
		SHA256:        sha,
		Name:          threat.Name,
		Type:          threat.Type,
		Severity:      threat.Severity,
		QuarantinedAt: time.Now().UTC().Format(time.RFC3339),
		RuleName:      threat.RuleName,
		RuleSetID:     threat.RuleSetID,
		fileRights:    rightsOf(info),
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		discard()
		return "", fmt.Errorf("failed to encode quarantine manifest: %w", err)
	}
	// Write the payload first, then the manifest: an agent that stops here
	// leaves the original at its place and a payload without a manifest, which
	// a restore refuses.
	if err := os.WriteFile(manifestPath, manifestBytes, 0o600); err != nil {
		discard()
		return "", fmt.Errorf("failed to write quarantine manifest: %w", err)
	}

	// Windows removes a file only after its last handle is closed.
	_ = src.Close()
	testPoint(testHookBeforeOriginalRemoved)
	if err := folder.Remove(info); err != nil {
		discard()
		return "", fmt.Errorf("failed to remove original threat after quarantine: %w", err)
	}

	return dest, nil
}

// openThreatFile opens the file of a threat, or a quarantined copy that is not
// in the agent's own folder, and the folder it is in.
func openThreatFile(verb, path string) (*tools.PlainFolder, *os.File, os.FileInfo, error) {
	folder, err := tools.OpenPlainFolder(verb, filepath.Clean(path), tools.PlainFolderOptions{AllowCloudFolders: true})
	if err != nil {
		return nil, nil, nil, err
	}
	f, info, err := folder.OpenFile()
	if err != nil {
		folder.Close()
		return nil, nil, nil, err
	}
	return folder, f, info, nil
}

// maxQuarantineBase is the length in bytes of the part of a file's name that
// the name of its copy keeps. A name can have 255; the time and the extension
// of the manifest need 29.
const maxQuarantineBase = 200

func shortBase(name string) string {
	if len(name) <= maxQuarantineBase {
		return name
	}
	end := maxQuarantineBase
	for end > 0 && !utf8.RuneStart(name[end]) {
		end--
	}
	return name[:end]
}

// writeQuarantinePayload writes the encoded copy to a new file at destPath. An
// error leaves nothing that it wrote.
func writeQuarantinePayload(destPath string, src io.Reader) (string, error) {
	dst, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	sha, err := encodeStream(dst, src)
	if err == nil {
		err = dst.Sync()
	}
	if closeErr := dst.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		if rmErr := os.Remove(destPath); rmErr != nil {
			log.Warn("failed to clean up partial quarantine entry", "path", destPath, "error", rmErr.Error())
		}
		return "", err
	}
	return sha, nil
}

// CheckQuarantineSource checks the source of a restore. A payload inside the
// agent's own default quarantine folder is the agent's own file; that folder
// lives inside the agent's data folder, which is a protected location for
// every other operation, so it is not checked against the protected
// locations. Any other source must pass the file operations' path checks.
func CheckQuarantineSource(cleanSource string) error {
	if inDefaultQuarantine(cleanSource) {
		return nil
	}
	return tools.EnforcePathContainment("restore", cleanSource)
}

func inDefaultQuarantine(cleanSource string) bool {
	rel, err := filepath.Rel(filepath.Clean(ownQuarantineDir()), cleanSource)
	return err == nil && rel != "." && rel != ".." &&
		!strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// restoring holds the copies that are being restored right now.
var restoring sync.Map

// RestoreQuarantined reverses a quarantine. If quarantinedPath has a sibling
// `.bqz.json` manifest, the file is XOR-decoded, its digest is verified
// against the manifest, and it is written to the manifest's OriginalPath (or
// the caller's explicit originalPath, if given). It gets the mode and owner of
// the manifest when the copy is in the agent's own folder, and is the agent's
// own file otherwise. A `.bqz` payload without its manifest is refused. Any
// other entry without one (a pre-W01 plain-rename quarantine entry) is copied
// as it is; originalPath is required for it.
//
// The target is written through its folder, held open: a folder on the way
// that is a link, or on Windows any other reparse point, is refused, and so is
// a target that exists. The file gets its name when it is complete, and the
// quarantined copy is removed only after that, so a restore that was stopped
// can be repeated: when the target is a file with the content of the manifest
// already, only what is left of the copy is removed.
func RestoreQuarantined(quarantinedPath, originalPath string) (string, error) {
	cleanSource := filepath.Clean(quarantinedPath)
	if err := CheckQuarantineSource(cleanSource); err != nil {
		return "", err
	}
	if _, running := restoring.LoadOrStore(cleanSource, true); running {
		return "", fmt.Errorf("the quarantined file %s is being restored already", cleanSource)
	}
	defer restoring.Delete(cleanSource)

	manifestPath := quarantineManifestPath(cleanSource)
	manifest, manifestEntry, err := readQuarantineManifest(manifestPath)
	if err != nil {
		return "", err
	}
	defer manifestEntry.close()
	payload, err := openQuarantineEntry(cleanSource)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("failed to open the quarantined file: %w", err)
	}
	defer payload.close()
	if manifest == nil && payload == nil {
		return "", fmt.Errorf("neither the quarantined copy nor its record is at %s, so there is nothing to restore; an earlier restore may have put the file back", cleanSource)
	}
	if manifest == nil && isQuarantinePayload(cleanSource) {
		return "", fmt.Errorf("the record of the quarantined file is missing (%s), so the file cannot be restored; the copy stays in quarantine", manifestPath)
	}

	target := originalPath
	if target == "" && manifest != nil {
		target = manifest.OriginalPath
	}
	if target == "" {
		return "", fmt.Errorf("no original path is known for %s and none was given", cleanSource)
	}
	cleanTarget := filepath.Clean(target)
	if err := tools.EnforcePathContainment("write", cleanTarget); err != nil {
		return "", err
	}

	if payload == nil {
		err = checkRestoredBefore(cleanSource, cleanTarget, manifest)
	} else {
		err = writeRestoredFile(payload, cleanTarget, manifest)
	}
	if err != nil {
		return "", err
	}

	// The file is back. Remove the payload first, then the manifest: an agent
	// that stops between the two leaves a manifest that says what was there.
	// What cannot be removed does not undo the restore.
	payload.remove()
	testPoint(testHookBeforeManifestRemoved)
	manifestEntry.remove()

	return cleanTarget, nil
}

// quarantineEntry is a quarantined copy or its manifest, open for reading.
type quarantineEntry struct {
	path   string
	file   *os.File
	info   os.FileInfo
	folder *tools.PlainFolder // nil in the agent's own folder
}

// openQuarantineEntry opens a quarantined copy or its manifest. The agent's own
// folder is written by the agent alone; a file anywhere else is judged like a
// threat's file.
func openQuarantineEntry(path string) (*quarantineEntry, error) {
	entry := &quarantineEntry{path: path}
	var err error
	if !inDefaultQuarantine(path) {
		if entry.folder, entry.file, entry.info, err = openThreatFile("restore", path); err != nil {
			return nil, err
		}
		return entry, nil
	}
	if entry.file, err = os.Open(path); err != nil {
		return nil, err
	}
	if entry.info, err = entry.file.Stat(); err != nil {
		_ = entry.file.Close()
		return nil, err
	}
	return entry, nil
}

func (e *quarantineEntry) close() {
	if e == nil {
		return
	}
	_ = e.file.Close()
	if e.folder != nil {
		e.folder.Close()
	}
}

// remove deletes the entry after a restore.
func (e *quarantineEntry) remove() {
	if e == nil {
		return
	}
	// Windows removes a file only after its last handle is closed.
	_ = e.file.Close()
	var err error
	if e.folder != nil {
		err = e.folder.Remove(e.info)
	} else {
		err = os.Remove(e.path)
	}
	if err != nil && !os.IsNotExist(err) {
		log.Warn("failed to remove quarantine entry after restore", "path", e.path, "error", err.Error())
	}
}

// maxManifestSize is far above what a manifest holds.
const maxManifestSize = 1 << 20

// readQuarantineManifest returns nil without an error when there is none.
func readQuarantineManifest(path string) (*QuarantineManifest, *quarantineEntry, error) {
	entry, err := openQuarantineEntry(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, fmt.Errorf("failed to read quarantine manifest: %w", err)
	}
	var manifest QuarantineManifest
	raw, err := io.ReadAll(io.LimitReader(entry.file, maxManifestSize))
	if err != nil {
		err = fmt.Errorf("failed to read quarantine manifest: %w", err)
	} else if err = json.Unmarshal(raw, &manifest); err != nil {
		err = fmt.Errorf("failed to parse quarantine manifest: %w", err)
	} else if _, ok := supportedManifestVersions[manifest.V]; !ok {
		err = fmt.Errorf("unsupported quarantine manifest version %d", manifest.V)
	}
	if err != nil {
		entry.close()
		return nil, nil, err
	}
	return &manifest, entry, nil
}

// restoreTempName is the name a file has while it is written. It follows from
// the name of the quarantined copy, so that a repeated restore finds what a
// stopped one left.
func restoreTempName(cleanSource string) string {
	sum := sha256.Sum256([]byte(filepath.Base(cleanSource)))
	return ".breeze-restore-" + hex.EncodeToString(sum[:8]) + ".tmp"
}

// nameRestoredFile gives the complete file its own name. A test may stand for
// a volume that cannot.
var nameRestoredFile = (*tools.PlainFolder).AddName

// checkRestoredBefore returns nil when an earlier restore put the file back and
// removed the copy, so that only the manifest is left.
func checkRestoredBefore(cleanSource, cleanTarget string, manifest *QuarantineManifest) error {
	folder, err := tools.OpenPlainFolder("write", cleanTarget, tools.PlainFolderOptions{})
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err == nil {
		defer folder.Close()
		if holdsRecordedContent(folder, manifest) {
			if err := folder.Beside(restoreTempName(cleanSource)).Clear(); err != nil {
				log.Warn("failed to clean up after a restore", "error", err.Error())
			}
			return nil
		}
	}
	return fmt.Errorf("the quarantined copy %s is gone, and %s is not the file that was quarantined", cleanSource, cleanTarget)
}

// holdsRecordedContent reports whether the target is an ordinary file with the
// digest of the manifest.
func holdsRecordedContent(target *tools.PlainFolder, manifest *QuarantineManifest) bool {
	if manifest == nil || manifest.SHA256 == "" {
		return false
	}
	f, _, err := target.OpenFile()
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	sum := sha256.New()
	if _, err := io.Copy(sum, f); err != nil {
		return false
	}
	return hex.EncodeToString(sum.Sum(nil)) == manifest.SHA256
}

// writeRestoredFile writes the quarantined file to a new file at cleanTarget:
// under a name of its own first, then, when it is complete, under the name it
// had. An error leaves nothing there. A file with the recorded content that is
// there already is left as it is.
func writeRestoredFile(payload *quarantineEntry, cleanTarget string, manifest *QuarantineManifest) error {
	folder, err := tools.OpenPlainFolder("write", cleanTarget, tools.PlainFolderOptions{Create: true})
	if err != nil {
		return err
	}
	defer folder.Close()
	temp := folder.Beside(restoreTempName(payload.path))
	if err := temp.Clear(); err != nil {
		return fmt.Errorf("cannot remove what an earlier restore left: %w", err)
	}
	if err := folder.CheckFree(); err != nil {
		if holdsRecordedContent(folder, manifest) {
			return nil
		}
		return err
	}
	written, err := fillRestoredFile(temp, payload, manifest)
	if err != nil {
		return err
	}
	testPoint(testHookBeforeRestoredName)
	err = nameRestoredFile(folder, temp, written)
	removeRestoredPart(temp, written)
	if !errors.Is(err, errors.ErrUnsupported) {
		return err
	}
	// This volume gives a file no second name: write it under its own name.
	_, err = fillRestoredFile(folder, payload, manifest)
	return err
}

// fillRestoredFile creates the file and writes the content, mode and owner of
// the quarantined file to it. An error leaves nothing there.
func fillRestoredFile(at *tools.PlainFolder, payload *quarantineEntry, manifest *QuarantineManifest) (os.FileInfo, error) {
	dst, err := at.CreateNew(0o600)
	if err != nil {
		return nil, err
	}
	err = writeRestoredContent(dst, payload, manifest)
	// On a FAT volume a file gets its number with its first content, so what
	// the file is is asked last.
	written, statErr := dst.Stat()
	for _, end := range []error{statErr, dst.Close()} {
		if err == nil && end != nil {
			err = fmt.Errorf("failed to finalize restored file: %w", end)
		}
	}
	if err != nil {
		if written != nil {
			removeRestoredPart(at, written)
		}
		return nil, err
	}
	return written, nil
}

func removeRestoredPart(at *tools.PlainFolder, created os.FileInfo) {
	if err := at.Remove(created); err != nil && !os.IsNotExist(err) {
		log.Warn("failed to clean up after a restore", "error", err.Error())
	}
}

func writeRestoredContent(dst *os.File, payload *quarantineEntry, manifest *QuarantineManifest) error {
	if _, err := payload.file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	var rights fileRights
	if manifest != nil {
		sha, err := decodeStream(dst, payload.file)
		if err != nil {
			return fmt.Errorf("failed to decode quarantine payload: %w", err)
		}
		if manifest.SHA256 != "" && sha != manifest.SHA256 {
			return fmt.Errorf("restored file digest %s does not match manifest digest %s", sha, manifest.SHA256)
		}
		// The mode and owner of the record count only for a copy in the
		// agent's own folder.
		if payload.folder == nil {
			rights = manifest.fileRights
		}
	} else {
		if _, err := io.Copy(dst, payload.file); err != nil {
			return fmt.Errorf("failed to restore file: %w", err)
		}
		rights = rightsOf(payload.info)
	}
	if err := dst.Sync(); err != nil {
		return fmt.Errorf("failed to finalize restored file: %w", err)
	}
	if err := applyRights(dst, rights); err != nil {
		return fmt.Errorf("cannot give the file its former owner and mode: %w", err)
	}
	return nil
}

func isQuarantinePayload(path string) bool {
	return strings.EqualFold(filepath.Ext(path), quarantinePayloadExt)
}

func quarantineManifestPath(payloadPath string) string {
	if isQuarantinePayload(payloadPath) {
		return payloadPath[:len(payloadPath)-len(quarantinePayloadExt)] + quarantineManifestExt
	}
	return payloadPath + quarantineManifestExt
}
