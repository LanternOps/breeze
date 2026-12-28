package security

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"sync"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/yarascan"
)

// maxHashBytes: files larger than this get Threat.SHA256 == "".
const maxHashBytes = 256 << 20

// maxLoggedFileErrors bounds per-file error log lines for one scan; the rest
// are only counted (ScanOutcome.FilesFailed).
const maxLoggedFileErrors = 20

// ErrNoScanWorkers is returned by walkAndMatch when every worker is gone —
// none could start its matcher, or all lost their engine mid-scan (e.g. the
// YARA engine failed to instantiate or re-instantiate). The walkResult still
// carries any threats found before that. Callers fall back to the legacy
// matcher rather than reporting a clean scan.
var ErrNoScanWorkers = errors.New("no IOC scan worker available")

func defaultScanWorkers() int {
	n := runtime.NumCPU() / 2
	if n < 1 {
		n = 1
	}
	if n > 4 {
		n = 4
	}
	return n
}

// walkConfig captures how the two engines differ in one walk.
type walkConfig struct {
	Workers int
	// SkipOversized drops files above options.MaxFileSize before they reach
	// the matcher (they are not counted as scanned). The legacy matcher
	// applies the size cap itself, to content only — filename signatures
	// still match on big files — so it must see every file.
	SkipOversized bool
	// FileErrorsFatal joins per-file and per-directory errors into the
	// returned error, as W01's single-goroutine walk did. With it off, such
	// errors are counted in walkResult.FilesFailed and a sample is logged,
	// and the scan completes with what it could read — one locked or
	// vanished file must not discard a whole scan's detections.
	FileErrorsFatal bool
	// Background lowers each worker's OS-thread priority (DECISION W02-c).
	Background bool
	// afterWalk, when set, runs after the walk has queued every file and
	// before the job channel is closed; workers may still be mid-scan. Tests
	// use it to change the tree only after the walk has seen it. Unexported
	// and nil in production.
	afterWalk func()
}

func legacyWalkConfig() walkConfig { return walkConfig{Workers: 1, FileErrorsFatal: true} }

func yaraWalkConfig() walkConfig {
	return walkConfig{Workers: defaultScanWorkers(), SkipOversized: true, Background: true}
}

type walkResult struct {
	Threats      []Threat
	FilesScanned int
	FilesFailed  int
}

type fileJob struct {
	path string
	size int64
	info fs.FileInfo // what the walk saw; the worker opens only this file
}

// errCollector is the one place walk/scan errors go; it applies the
// FileErrorsFatal policy.
type errCollector struct {
	mu     sync.Mutex
	fatal  bool
	errs   []error
	failed int
	logged int
}

func (c *errCollector) file(path string, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fatal {
		c.errs = append(c.errs, err)
		return
	}
	c.failed++
	if c.logged < maxLoggedFileErrors {
		c.logged++
		log.Warn("IOC scan could not scan a file", "path", path, "error", err.Error())
	}
}

// skipped records a file the system would not let the scan read: it counts
// as failed and is logged, but never ends the scan, whatever the policy.
func (c *errCollector) skipped(path string, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.failed++
	if c.logged < maxLoggedFileErrors {
		c.logged++
		log.Warn("IOC scan could not open a file", "path", path, "error", err.Error())
	}
}

// always records an error that is fatal regardless of policy.
func (c *errCollector) always(err error) {
	c.mu.Lock()
	c.errs = append(c.errs, err)
	c.mu.Unlock()
}

// walkAndMatch walks paths with one producer and cfg.Workers goroutines that
// each own one matcher Worker (one wasm instance) for the whole scan. A
// cancelled ctx returns what was found so far plus ctx.Err().
func walkAndMatch(ctx context.Context, paths []string, options threatScanOptions, m yarascan.Matcher, cfg walkConfig) (walkResult, error) {
	if cfg.Workers < 1 {
		cfg.Workers = 1
	}
	// workCtx is also cancelled when every worker has failed to start, so
	// the producer never blocks on a channel nobody reads.
	workCtx, cancelWork := context.WithCancel(ctx)
	defer cancelWork()

	jobs := make(chan fileJob, cfg.Workers*4)
	// One scope per walk: the protected-location rules, and the protected
	// files' identities (collected once, on first need).
	scope := tools.NewScanScope()
	ec := &errCollector{fatal: cfg.FileErrorsFatal}
	var (
		mu       sync.Mutex
		threats  []Threat
		seen     = map[string]struct{}{}
		scanned  int
		alive    = cfg.Workers
		initErrs []error
		lostErrs []error
		skipped  int // queued files dropped because the scan was cancelled
	)
	// retire removes a worker from the pool; when the last one goes the
	// producer is stopped so it never blocks on a channel nobody reads.
	retire := func() {
		alive--
		if alive == 0 {
			cancelWork()
		}
	}

	var wg sync.WaitGroup
	for i := 0; i < cfg.Workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if cfg.Background {
				// Never unlocked: the runtime retires this thread with the
				// goroutine, so the lowered priority never leaks (W02-c).
				runtime.LockOSThread()
				yarascan.EnterBackgroundThread()
			}
			w, err := m.NewWorker()
			if err != nil {
				mu.Lock()
				initErrs = append(initErrs, err)
				retire()
				mu.Unlock()
				return // do NOT drain: healthy workers own the remaining jobs
			}
			defer w.Close()
			for job := range jobs {
				if workCtx.Err() != nil {
					mu.Lock()
					skipped++
					mu.Unlock()
					continue // drain without scanning so the producer unblocks
				}
				// Files over the size limit are judged by the size the walk
				// measured, before anything is opened: the rule-set engine
				// never sees them (the walk does not queue them), and the
				// built-in signatures match only their names.
				oversize := options.MaxFileSize > 0 && job.size > options.MaxFileSize
				var (
					f    *os.File
					info fs.FileInfo
					err  error
					size = job.size
				)
				if !oversize {
					// Open once, check the handle, and scan, quote evidence
					// from and hash that same handle.
					f, info, err = scanOpen(scope, job.path, job.info)
					if errors.Is(err, tools.ErrScanSkipped) {
						continue
					}
					if err == nil {
						// The limit applies to the file as it is now: it may
						// have grown since the walk measured it. The scan
						// reads at most the size measured here.
						size = info.Size()
						if cfg.SkipOversized && options.MaxFileSize > 0 && size > options.MaxFileSize {
							_ = f.Close()
							continue
						}
					}
				}
				var matches []yarascan.Match
				if err == nil {
					matches, err = w.ScanFile(f, size, job.path)
				}
				closeJob := func() {
					if f != nil {
						_ = f.Close()
					}
				}
				// W01 counted every file offered to the matcher; the YARA walk
				// counts only files actually scanned (failures are FilesFailed).
				if err == nil || cfg.FileErrorsFatal {
					mu.Lock()
					scanned++
					mu.Unlock()
				}
				if errors.Is(err, yarascan.ErrWorkerUnavailable) {
					// This worker's engine is gone for good: count the file,
					// leave the remaining jobs to the healthy workers.
					closeJob()
					ec.file(job.path, err)
					mu.Lock()
					lostErrs = append(lostErrs, err)
					retire()
					mu.Unlock()
					return
				}
				if err != nil {
					closeJob()
					switch {
					case cfg.FileErrorsFatal && os.IsPermission(err):
						// W01 skips permission-denied files silently.
					case isPerFileError(err):
						// The system refused this one file (an antivirus
						// block, a sharing or lock violation): a failed
						// file, never the end of the scan, in either mode.
						ec.skipped(job.path, err)
					default:
						ec.file(job.path, err)
					}
					continue
				}
				if len(matches) == 0 {
					closeJob()
					continue
				}
				sum, hashErr := "", error(nil)
				switch {
				case f == nil:
					hashErr = errNotOpened // matched by name only; not auto-quarantined
				case job.size <= maxHashBytes:
					sum, hashErr = readerSHA256(f)
					if hashErr != nil {
						log.Warn("could not hash a matched file; it will not be auto-quarantined", "path", job.path, "error", hashErr.Error())
					}
				}
				closeJob()
				mu.Lock()
				for _, mt := range matches {
					key := mt.RuleSetID + "|" + mt.RuleName + "|" + job.path
					if _, dup := seen[key]; dup {
						continue
					}
					seen[key] = struct{}{}
					th := threatFromMatch(mt, job.path, sum)
					th.hashFailed = hashErr != nil
					threats = append(threats, th)
				}
				mu.Unlock()
			}
		}()
	}

	walkErr := produce(workCtx, uniquePaths(paths), options, cfg, jobs, ec, scope)
	if cfg.afterWalk != nil {
		cfg.afterWalk()
	}
	close(jobs)
	wg.Wait()

	if alive == 0 {
		// Every worker failed to start or lost its engine. Keep whatever was
		// found before that; the caller falls back to the legacy matcher.
		return walkResult{Threats: threats, FilesScanned: scanned, FilesFailed: ec.failed},
			fmt.Errorf("%w: %w", ErrNoScanWorkers, errors.Join(append(initErrs, lostErrs...)...))
	}
	for _, err := range lostErrs {
		log.Warn("IOC scan worker lost its engine; continuing with fewer workers", "error", err.Error())
	}
	for _, err := range initErrs {
		log.Warn("IOC scan worker failed to start; continuing with fewer workers", "error", err.Error())
	}
	if walkErr == nil && skipped > 0 && ctx.Err() != nil {
		// The producer finished before the deadline, but queued files were
		// dropped when it fired: that is still a timed-out, partial scan.
		walkErr = ctx.Err()
	}
	if walkErr != nil {
		// Report the caller's own deadline/cancel, not workCtx's.
		if ctx.Err() != nil {
			walkErr = ctx.Err()
		}
		ec.always(walkErr)
	}
	if cfg.Workers > 1 {
		// Worker interleaving is nondeterministic; keep results stable.
		sort.SliceStable(threats, func(i, j int) bool {
			a, b := threats[i], threats[j]
			if a.Path != b.Path {
				return a.Path < b.Path
			}
			if a.RuleSetID != b.RuleSetID {
				return a.RuleSetID < b.RuleSetID
			}
			return a.Name < b.Name
		})
	}
	return walkResult{Threats: threats, FilesScanned: scanned, FilesFailed: ec.failed}, errors.Join(ec.errs...)
}

func threatFromMatch(mt yarascan.Match, path, sum string) Threat {
	t := Threat{
		Name: mt.RuleName, Type: mt.ThreatType, Severity: mt.Severity, Path: path,
		RuleSetID: mt.RuleSetID, SHA256: sum,
	}
	if mt.RuleSetID != "" {
		// YARA hit: rule-level detail (C3). Legacy signature hits keep the
		// W01 shape (name/type/severity/path) plus sha256.
		t.RuleName, t.RuleID = mt.RuleName, mt.RuleID
		t.Tags, t.MatchedStrings = mt.Tags, mt.Strings
		t.autoQuarantine = mt.AutoQuarantine
	}
	return t
}

var errHashTooLarge = errors.New("file exceeds the hashing cap")

// fileSHA256 hashes p (at most maxHashBytes). An error means the file could
// not be identified, which callers must not treat as "verified".
// The file is opened as QuarantineThreat opens it.
func fileSHA256(p string) (string, error) {
	folder, f, _, err := openThreatFile("quarantine", p)
	if err != nil {
		return "", err
	}
	defer folder.Close()
	defer func() { _ = f.Close() }()
	return readerSHA256(f)
}

// scanOpen opens a queued file through the scan's checks (a variable so a
// test can count opens or make one fail).
var scanOpen = func(s *tools.ScanScope, path string, walked fs.FileInfo) (*os.File, fs.FileInfo, error) {
	return s.OpenFile(path, walked)
}

// errNotOpened marks a match on a file that was not opened (over the size
// limit, matched by name only), so it is not hashed or auto-quarantined.
var errNotOpened = errors.New("the file was not opened")

// readerSHA256 hashes r from its start (at most maxHashBytes), whatever its
// current offset, so the handle a worker scanned can be hashed as is.
func readerSHA256(r io.ReaderAt) (string, error) {
	h := sha256.New()
	n, err := io.Copy(h, io.NewSectionReader(r, 0, maxHashBytes+1))
	if err != nil {
		return "", err
	}
	if n > maxHashBytes {
		return "", errHashTooLarge
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// produce walks roots and feeds regular files to jobs. The walk rules are
// W01's detectThreatsCtx verbatim: os.Lstat on roots, symlinks never
// followed, permission-denied directories skipped, exclusions by
// isExcludedPath, regular files only.
func produce(ctx context.Context, roots []string, options threatScanOptions, cfg walkConfig, jobs chan<- fileJob, ec *errCollector, scope *tools.ScanScope) error {
	send := func(p string, info fs.FileInfo) error {
		// Load the file's ID now, while the walk is looking at it: on Windows
		// a walked FileInfo otherwise reads it lazily, by path, when it is
		// first compared, which would be after the worker's open.
		_ = os.SameFile(info, info)
		size := info.Size()
		if cfg.SkipOversized && options.MaxFileSize > 0 && size > options.MaxFileSize {
			return nil
		}
		select {
		case jobs <- fileJob{path: p, size: size, info: info}:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	for _, root := range roots {
		if err := ctx.Err(); err != nil {
			return err
		}
		if root == "" || isExcludedPath(root, options.ExcludePaths) {
			continue
		}
		// A root must be an absolute path in an accepted form and must not
		// be a protected location at its canonical spelling. A refused root
		// is reported; a missing one is skipped, as before.
		scanRoot, err := scope.CheckRoot(root)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				ec.file(root, err)
			}
			continue
		}
		// WalkPath enters a volume mounted at a folder (Windows); for any
		// other root it is the root itself.
		root = scanRoot.WalkPath()
		info, err := os.Lstat(root)
		if err != nil {
			if !os.IsNotExist(err) {
				ec.file(root, err)
			}
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if !info.IsDir() {
			if info.Mode().IsRegular() {
				if err := send(root, info); err != nil {
					return err
				}
			}
			continue
		}
		err = filepath.WalkDir(root, func(cur string, d fs.DirEntry, werr error) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if werr != nil {
				if os.IsPermission(werr) {
					return fs.SkipDir
				}
				ec.file(cur, werr)
				return nil
			}
			if isExcludedPath(cur, options.ExcludePaths) {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				if !os.IsPermission(err) {
					ec.file(cur, err)
				}
				return nil
			}
			if scope.Skip(scanRoot, cur, fi) {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if d.IsDir() || !fi.Mode().IsRegular() {
				return nil
			}
			return send(cur, fi)
		})
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		if err != nil && !os.IsPermission(err) {
			ec.file(root, err)
		}
	}
	return nil
}

// WalkOptions configures WalkAndMatch.
type WalkOptions struct {
	Workers     int   // <1 ⇒ the agent default
	MaxFileSize int64 // bytes; <=0 ⇒ the agent default (25 MiB)
	Exclusions  []string
}

// WalkResult is WalkAndMatch's outcome.
type WalkResult struct {
	Threats      []Threat
	FilesScanned int
	FilesFailed  int
}

// WalkAndMatch runs the agent's YARA-mode walk (same exclusions, size cap,
// per-file error policy and background-priority workers) with an arbitrary
// matcher. It exists for cmd/breeze-yarac's benchmark so the lab numbers
// measure the code the agent ships, not a copy of it.
func WalkAndMatch(ctx context.Context, paths []string, m yarascan.Matcher, o WalkOptions) (WalkResult, error) {
	options := defaultThreatScanOptions()
	if o.MaxFileSize > 0 {
		options.MaxFileSize = o.MaxFileSize
	}
	options.ExcludePaths = append(options.ExcludePaths, o.Exclusions...)
	cfg := yaraWalkConfig()
	if o.Workers > 0 {
		cfg.Workers = o.Workers
	}
	res, err := walkAndMatch(ctx, paths, options, m, cfg)
	return WalkResult(res), err
}
