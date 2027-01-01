package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

// logUnfinishedRun says in this helper's own log why a backup ended without a
// result, whatever its kind. The server gets the reason, but it is needed here
// as well. A run that saved its part before it was stopped is a success.
func logUnfinishedRun(req backupipc.BackupCommandRequest, result backupipc.BackupCommandResult, stopped bool, job *backup.BackupJob, elapsed time.Duration) {
	if result.Success || !isBackupWorkload(req.CommandType) {
		return
	}
	var payload struct {
		JobID string `json:"jobId"`
	}
	_ = json.Unmarshal(req.Payload, &payload) // may be the reason it failed
	if payload.JobID == "" {
		payload.JobID = req.CommandID
	}
	level, message := slog.LevelError, "Backup run ended with an error"
	// A run can also fail for a reason of its own after it was told to stop.
	if stopped && (strings.HasPrefix(result.Stderr, "backup stopped") || strings.Contains(result.Stderr, context.Canceled.Error())) {
		level, message = slog.LevelInfo, "Backup run was stopped on request"
	}
	attrs := []any{"jobId", payload.JobID, "commandType", req.CommandType, "elapsedMs", elapsed.Milliseconds()}
	// The other lines of a file backup carry its own id.
	if job != nil {
		attrs = append(attrs, "runId", job.ID, "phase", job.LastPhase)
	}
	logging.L("backup").Log(context.Background(), level, message, append(attrs, "reason", loggedReason(result.Stderr))...)
}

const maxLoggedReason = 4096

var loggedURL = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s"'<>]+`)

// loggedReason removes sign-in data and signatures from links. A joined error
// can be long and its cause can come last, so keep both ends.
func loggedReason(reason string) string {
	reason = loggedURL.ReplaceAllStringFunc(reason, func(raw string) string {
		u, err := url.Parse(raw)
		if err != nil {
			return "<url>"
		}
		u.User, u.RawQuery, u.Fragment = nil, "", ""
		return u.String()
	})
	if len(reason) > maxLoggedReason {
		reason = reason[:maxLoggedReason/2] + " [...] " + reason[len(reason)-maxLoggedReason/2:]
	}
	return strings.ToValidUTF8(reason, "")
}
