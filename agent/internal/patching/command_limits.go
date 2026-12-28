package patching

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

const (
	patchScanTimeout   = 2 * time.Minute
	patchListTimeout   = 2 * time.Minute
	patchMutateTimeout = 30 * time.Minute
	// yumSecurityLookupTimeout bounds the best-effort `updateinfo list
	// --security` lookup that follows check-update in a dnf/yum scan.
	yumSecurityLookupTimeout = 45 * time.Second
	patchScannerLimit        = 1024 * 1024
	patchOutputLimit         = 16 * 1024
	patchFieldLimit          = 256
	patchDescriptionLimit    = 1024
	patchResultItemLimit     = 5000
)

var validAptPkgName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._:@~-]{0,127}$`)
var validYumPkgName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._:@~-]{0,127}$`)
var validBrewPkgName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._/@-]{0,255}$`)

func commandOutputWithTimeout(timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := procspawn.CommandContext(ctx, name, args...)
	output, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s timed out: %w", name, ctx.Err())
	}
	return output, err
}

func runCmdOutputWithTimeout(cmd *exec.Cmd, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	timeoutCmd := procspawn.CommandContext(ctx, cmd.Path, cmd.Args[1:]...)
	timeoutCmd.Env = cmd.Env
	timeoutCmd.Dir = cmd.Dir
	output, err := timeoutCmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s timed out: %w", cmd.Path, ctx.Err())
	}
	return output, err
}

func commandCombinedOutputWithTimeout(timeout time.Duration, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := procspawn.CommandContext(ctx, name, args...)
	output, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s timed out: %w", name, ctx.Err())
	}
	return output, err
}

func runCmdCombinedOutputWithTimeout(cmd *exec.Cmd, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	timeoutCmd := procspawn.CommandContext(ctx, cmd.Path, cmd.Args[1:]...)
	timeoutCmd.Env = cmd.Env
	timeoutCmd.Dir = cmd.Dir
	output, err := timeoutCmd.CombinedOutput()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s timed out: %w", cmd.Path, ctx.Err())
	}
	return output, err
}

// commandExitCode is the exit code of a command that ran to its end; ok is false
// when it did not start, or was stopped by the timeout or a signal.
func commandExitCode(err error) (code int, ok bool) {
	var exit interface {
		error
		ExitCode() int
	}
	// commandOutputWithTimeout returns a timeout without the exit of the process it stopped.
	if !errors.As(err, &exit) || exit.ExitCode() < 0 {
		return 0, false
	}
	return exit.ExitCode(), true
}

func newPatchScanner(output []byte) *bufio.Scanner {
	scanner := bufio.NewScanner(bytes.NewReader(output))
	scanner.Buffer(make([]byte, 0, 64*1024), patchScannerLimit)
	return scanner
}

func truncatePatchOutput(output []byte) string {
	text := strings.TrimSpace(string(output))
	if len(text) <= patchOutputLimit {
		return text
	}
	return strings.TrimSpace(wholeCharacters(text[:patchOutputLimit])) + "... [truncated]"
}

// tailPatchOutput keeps the END of output, where apt and dpkg print the error
// that ended the run.
func tailPatchOutput(output []byte) string {
	return tailPatchText(string(output), patchOutputLimit)
}

// wholeCharacters drops the part of a character that a cut by length left.
func wholeCharacters(cut string) string {
	return strings.ToValidUTF8(cut, "")
}

func tailPatchText(text string, limit int) string {
	text = strings.TrimSpace(text)
	if len(text) <= limit {
		return text
	}
	return "[truncated] ..." + strings.TrimSpace(wholeCharacters(text[len(text)-limit:]))
}

var urlCredentials = regexp.MustCompile(`://[^/\s]*@`)

// withoutURLCredentials removes the credentials that the address of a
// repository, a mirror or an update server can carry.
func withoutURLCredentials(text string) string {
	return urlCredentials.ReplaceAllString(text, "://")
}

func truncatePatchField(value string) string {
	value = strings.TrimSpace(value)
	if len(value) <= patchFieldLimit {
		return value
	}
	return strings.TrimSpace(wholeCharacters(value[:patchFieldLimit])) + "... [truncated]"
}

func truncatePatchDescription(value string) string {
	value = strings.TrimSpace(value)
	if len(value) <= patchDescriptionLimit {
		return value
	}
	return strings.TrimSpace(wholeCharacters(value[:patchDescriptionLimit])) + "... [truncated]"
}

// validateAptPackageName rejects anything apt-get could read as other than a
// literal package name: a leading "-" is an option, and a trailing "-" is apt's
// "remove this package" modifier even inside `install` (so "libc6-" would
// remove libc6). A trailing "+" is left alone: real names end in it (g++), and
// apt matches an existing literal name before reading the modifier.
func validateAptPackageName(name string) error {
	if !validAptPkgName.MatchString(name) || strings.HasPrefix(name, "-") || strings.HasSuffix(name, "-") {
		return fmt.Errorf("invalid package name: %q", name)
	}
	return nil
}

func validateYumPackageName(name string) error {
	if !validYumPkgName.MatchString(name) || strings.HasPrefix(name, "-") {
		return fmt.Errorf("invalid package name: %q", name)
	}
	return nil
}

func validateBrewPackageName(name string) error {
	if !validBrewPkgName.MatchString(name) || strings.HasPrefix(name, "-") || strings.HasPrefix(name, "/") || strings.Contains(name, "..") {
		return fmt.Errorf("invalid package name: %q", name)
	}
	return nil
}

func validateConsoleUsername(username string) error {
	username = strings.TrimSpace(username)
	if username == "" || len(username) > 64 || strings.ContainsAny(username, " \t\r\n/\\") {
		return fmt.Errorf("invalid console username")
	}
	return nil
}
