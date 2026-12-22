package oemupdates

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/authenticode"
	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/oemupdates/bitlockerguard"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/procident"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

// processWaitDelay bounds how long Run waits for output pipes after a kill.
const processWaitDelay = 10 * time.Second

// defaultStdoutLimit bounds the stdout a lane may parse (W10: DCU writes its
// results only to stdout or to a path outside ProgramData).
const defaultStdoutLimit = 4 << 20

// procExec is the production Exec. It starts the exact path it was given (no
// shell, no PATH lookup) through procspawn and kills the process when ctx
// ends. stdout is kept, bounded, for the lane to parse as untrusted text; it
// is never uploaded or logged. stderr is discarded.
type procExec struct {
	// onExit runs after the process ends and before its result is read; a test
	// seam for a context that ends just after the process did.
	onExit func()
	// stdoutLimit overrides defaultStdoutLimit (tests).
	stdoutLimit int
}

// boundedBuffer keeps the first limit bytes and drops the rest, so a chatty
// tool can neither grow memory nor block on a full pipe.
type boundedBuffer struct {
	limit     int
	buf       []byte
	truncated bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - len(b.buf); room > 0 {
		if len(p) > room {
			b.buf = append(b.buf, p[:room]...)
			b.truncated = true
		} else {
			b.buf = append(b.buf, p...)
		}
	} else if len(p) > 0 {
		b.truncated = true
	}
	return len(p), nil
}

func (p procExec) Run(ctx context.Context, spec ExecSpec) (ExecResult, error) {
	if spec.Path == "" {
		return ExecResult{}, errors.New("no executable path")
	}
	cmd := procspawn.CommandContext(ctx, spec.Path, spec.Args...)
	limit := p.stdoutLimit
	if limit <= 0 {
		limit = defaultStdoutLimit
	}
	stdout := &boundedBuffer{limit: limit}
	cmd.Stdout, cmd.Stderr, cmd.Stdin = stdout, io.Discard, nil
	var outFile *os.File
	if spec.StdoutFile != "" {
		// The child gets the file handle itself, not a pipe through this
		// process, so its output still lands if the agent stops first.
		if !filepath.IsAbs(spec.StdoutFile) {
			return ExecResult{}, errors.New("stdout file must be an absolute path")
		}
		f, err := os.OpenFile(spec.StdoutFile, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return ExecResult{}, fmt.Errorf("open stdout file: %w", err)
		}
		outFile = f
		cmd.Stdout = f
	}
	cmd.WaitDelay = processWaitDelay
	// Record whether the context killed the process. A process that ended on
	// its own keeps its exit code, even if the context ended a moment later;
	// on Windows a killed process also "exits" (code 1), so its state alone
	// cannot tell the two apart.
	var killed atomic.Bool
	cmd.Cancel = func() error {
		// Only a kill that landed counts: a process that already exited keeps
		// its own exit code (Kill then returns os.ErrProcessDone).
		err := cmd.Process.Kill()
		if err == nil {
			killed.Store(true)
		}
		return err
	}
	err := cmd.Start()
	if err == nil {
		if spec.OnStart != nil {
			// cmd.Process holds the process, so its id cannot be reused yet.
			ref, rerr := procident.Of(int32(cmd.Process.Pid))
			if rerr != nil {
				log.Debug("vendor process creation time unreadable; its id alone is recorded", "pid", cmd.Process.Pid, "error", rerr.Error())
			}
			spec.OnStart(ref)
		}
		err = cmd.Wait()
	}
	if outFile != nil {
		_ = outFile.Close()
	}
	if p.onExit != nil {
		p.onExit()
	}
	if killed.Load() {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ExecResult{}, ctxErr
		}
		return ExecResult{}, errors.New("process killed")
	}
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		return ExecResult{}, err
	}
	if cmd.ProcessState == nil {
		return ExecResult{}, errors.New("process did not run")
	}
	res := ExecResult{ExitCode: exitCodeOf(cmd.ProcessState), Stdout: stdout.buf, StdoutTruncated: stdout.truncated}
	if outFile != nil {
		res.Stdout, res.StdoutTruncated, err = readBounded(spec.StdoutFile, limit)
		if err != nil {
			// The exit code stands; the lane reads an unreadable report as
			// unavailable.
			log.Warn("vendor process stdout file unreadable", "error", err.Error())
			res.Stdout, res.StdoutTruncated = nil, true
		}
	}
	return res, nil
}

// readBounded reads the first limit bytes of path; truncated says there were
// more.
func readBounded(path string, limit int) ([]byte, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, false, err
	}
	if len(data) > limit {
		return data[:limit], true, nil
	}
	return data, false, nil
}

type authenticodeVerifier struct{}

func (authenticodeVerifier) Verify(path string) (authenticode.Signer, error) {
	return authenticode.Verify(path)
}

type wallClock struct{}

func (wallClock) Now() time.Time { return time.Now() }

// ProductionDeps wires every seam to the real machine. preflight and progress
// come from the caller, which owns the config and the websocket.
func ProductionDeps(preflight func() error, progress func(stage string)) Deps {
	return Deps{
		Exec:          procExec{},
		Verifier:      authenticodeVerifier{},
		Fetcher:       httpFetcher{client: &http.Client{Timeout: downloadTimeout}},
		Power:         systemPower{},
		Protectors:    systemProtectors{},
		System:        systemInfo{},
		Clock:         wallClock{},
		Store:         DefaultStore(),
		Guard:         flashguard.Default(),
		Preflight:     preflight,
		Elevated:      isElevated,
		Progress:      progress,
		BitLockerHeld: productionBitLockerHeld,
	}
}

// ProductionGuardDeps wires the BitLocker guard to the real machine, with its
// record in the same agent-owned store as the run marker.
func ProductionGuardDeps() bitlockerguard.Deps {
	return bitlockerguard.SystemDeps(DefaultStore(), systemInfo{}.BootTime, detectPendingReboot)
}

// detectPendingReboot is the registry reading the reboot manager uses. It cannot
// fail: a key it cannot open reads as not pending.
func detectPendingReboot() (bool, error) {
	pending, _ := patching.DetectPendingReboot()
	return pending, nil
}

// productionBitLockerHeld treats an unreadable record as not held. That only lets
// the verification go ahead and report the volume as it is, which is true either
// way, where the opposite would hold the report back until it aged out.
func productionBitLockerHeld() bool {
	held, err := bitlockerguard.Held(ProductionGuardDeps())
	if err != nil {
		log.Warn("bitlocker guard record unreadable", "error", err.Error())
		return false
	}
	return held
}
