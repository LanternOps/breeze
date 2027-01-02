package hwhealth

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

type execResult struct {
	Stdout, Stderr []byte
	ExitCode       int
	Truncated      bool
	Duration       time.Duration
}

type toolRunner func(context.Context, time.Duration, string, ...string) (execResult, error)

type limitBuffer struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (b *limitBuffer) Len() int      { return b.buf.Len() }
func (b *limitBuffer) Bytes() []byte { return b.buf.Bytes() }
func (b *limitBuffer) Write(p []byte) (int, error) {
	n := len(p)
	left := b.limit - b.Len()
	if n > left {
		b.overflow = true
		p = p[:left]
	}
	_, _ = b.buf.Write(p)
	return n, nil
}

// runTool starts a vendor tool found by lookupTool. The lookup result can be
// an hour old, so holdTool checks the program again and keeps it unchanged
// until the process has started.
func runTool(parent context.Context, timeout time.Duration, path string, args ...string) (execResult, error) {
	tool, err := holdTool(path)
	if err != nil {
		return execResult{ExitCode: -1}, fmt.Errorf("tool skipped: %w", err)
	}
	return runProgram(parent, timeout, tool, args...)
}

// heldProgram is a program that is ready to be started.
type heldProgram struct {
	path string
	env  []string // nil keeps the agent's own environment
	// release, if set, is called once, as soon as the process has started or
	// failed to.
	release func()
}

// runProgram runs a program with bounded time and output.
func runProgram(parent context.Context, timeout time.Duration, program heldProgram, args ...string) (execResult, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	start := time.Now()
	cmd := procspawn.CommandContext(ctx, program.path, args...)
	if program.env != nil {
		cmd.Env = program.env
	}
	out := &limitBuffer{limit: 4 * 1024 * 1024}
	errout := &limitBuffer{limit: 64 * 1024}
	cmd.Stdout = out
	cmd.Stderr = errout
	cmd.WaitDelay = 10 * time.Second
	e := cmd.Start()
	if program.release != nil {
		program.release()
	}
	if e == nil {
		e = cmd.Wait()
	}
	r := execResult{Stdout: out.Bytes(), Stderr: errout.Bytes(), ExitCode: -1, Truncated: out.overflow || errout.overflow, Duration: time.Since(start)}
	if cmd.ProcessState != nil {
		r.ExitCode = cmd.ProcessState.ExitCode()
	}
	if ctx.Err() != nil {
		return r, ctx.Err()
	}
	if r.Truncated {
		return r, fmt.Errorf("output exceeds capture limit")
	}
	var exit *exec.ExitError
	if errors.As(e, &exit) {
		return r, nil
	}
	if errors.Is(e, exec.ErrWaitDelay) {
		return r, fmt.Errorf("output pipe did not close: %w", e)
	}
	return r, e
}
