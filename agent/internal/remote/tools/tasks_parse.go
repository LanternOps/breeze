package tools

import (
	"encoding/base64"
	"log/slog"
	"strconv"
	"strings"
)

func decB64(s string) string {
	if s == "" {
		return ""
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		slog.Warn("base64 decode failed, using raw value",
			"raw", s, "error", err.Error())
		return s
	}
	return string(b)
}

func parseTSVTasks(output string) []ScheduledTask {
	var tasks []ScheduledTask
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Split(line, "\x1f")
		if len(fields) < 9 {
			continue
		}

		// nil means the device gave no result. 0 is a result: success.
		var lastResult *int
		if v, err := strconv.Atoi(fields[8]); err == nil {
			lastResult = &v
		}

		var triggers []string
		if len(fields) > 9 && fields[9] != "" {
			for _, tb := range strings.Split(fields[9], "|") {
				if t := decB64(tb); t != "" {
					triggers = append(triggers, t)
				}
			}
		}

		tasks = append(tasks, ScheduledTask{
			Name:        decB64(fields[0]),
			Path:        decB64(fields[1]),
			Folder:      decB64(fields[2]),
			Status:      fields[3],
			Author:      decB64(fields[4]),
			Description: decB64(fields[5]),
			LastRun:     fields[6],
			NextRun:     fields[7],
			LastResult:  lastResult,
			Triggers:    triggers,
		})
	}
	return tasks
}
