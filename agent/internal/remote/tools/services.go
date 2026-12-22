package tools

import (
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/branding"
	"github.com/breeze-rmm/agent/internal/wire"
)

func validateServiceName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errorCodef(wire.ErrCodeInvalidArgument, "service name is required")
	}
	if trimmed != name {
		return "", errorCodef(wire.ErrCodeInvalidArgument, "service name must not include leading or trailing whitespace")
	}
	if _, truncated := truncateStringBytes(trimmed, maxServiceFieldBytes); truncated {
		return "", errorCodef(wire.ErrCodeInvalidArgument, "service name exceeds maximum length of %d bytes", maxServiceFieldBytes)
	}
	if strings.Contains(trimmed, "..") || strings.ContainsAny(trimmed, "/\x00\r\n\t") || !onlySystemdEscapes(trimmed) {
		return "", errorCodef(wire.ErrCodeInvalidArgument, "service name contains invalid characters")
	}
	return trimmed, nil
}

// macOSWatchdogLabel is the Breeze watchdog's launchd job.
const macOSWatchdogLabel = "com.breeze.watchdog"

// linuxWatchdogUnit is the Breeze watchdog's systemd unit (watchdogServiceName
// in cmd/breeze-watchdog/service_cmd_linux.go, which this package cannot
// import). The Windows name is branding.WatchdogServiceName.
const linuxWatchdogUnit = "breeze-watchdog"

// stopProtectedService refuses Stop on the Breeze watchdog service: the
// launchd job on macOS, the systemd unit on Linux (with or without the
// .service suffix) and the Windows service. The watchdog restarts the agent
// when the agent stops responding, so a stopped watchdog leaves the device
// without that recovery. On macOS it is a KeepAlive job, so Stop would boot it
// out. Each platform matches only its own name, case-insensitively like
// isAgentService. Start and Restart stay allowed: RestartService goes straight
// to restartServiceOS and never through StopService.
func stopProtectedService(goos, name string) error {
	var protected bool
	switch goos {
	case "darwin":
		protected = strings.EqualFold(name, macOSWatchdogLabel)
	case "linux":
		protected = strings.EqualFold(name, linuxWatchdogUnit) || strings.EqualFold(name, linuxWatchdogUnit+".service")
	case "windows":
		protected = strings.EqualFold(name, branding.WatchdogServiceName)
	}
	if protected {
		return errorCodef(wire.ErrCodeProtectedService, "cannot stop the Breeze watchdog service — it restarts the agent if the agent stops responding; use Restart instead")
	}
	return nil
}

// onlySystemdEscapes reports whether every backslash in name starts a systemd
// unit-name escape (\xHH, e.g. getty@a\x2db.service for the instance "a-b").
// systemd writes those escapes into the unit names it lists, so they must be
// accepted back; any other backslash is still refused.
func onlySystemdEscapes(name string) bool {
	for i := 0; i < len(name); i++ {
		if name[i] != '\\' {
			continue
		}
		if i+3 >= len(name) || name[i+1] != 'x' || !isHexDigit(name[i+2]) || !isHexDigit(name[i+3]) {
			return false
		}
		i += 3
	}
	return true
}

func isHexDigit(c byte) bool {
	return ('0' <= c && c <= '9') || ('a' <= c && c <= 'f') || ('A' <= c && c <= 'F')
}

// ListServices returns a list of system services
// Platform-specific implementations are in services_*.go files
func ListServices(payload map[string]any) CommandResult {
	startTime := time.Now()

	page := GetPayloadInt(payload, "page", 1)
	limit := GetPayloadInt(payload, "limit", 50)
	search := GetPayloadString(payload, "search", "")
	status := GetPayloadString(payload, "status", "")
	search, _ = truncateStringBytes(search, maxServiceFieldBytes)
	status, _ = truncateStringBytes(status, maxServiceFieldBytes)

	if page < 1 {
		page = 1
	}
	if limit < 1 || limit > 500 {
		limit = 50
	}

	services, err := listServicesOS(search, status)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}
	services, truncated := sanitizeServiceList(services)

	// Paginate
	total := len(services)
	totalPages := (total + limit - 1) / limit
	start := (page - 1) * limit
	end := start + limit

	if start > total {
		start = total
	}
	if end > total {
		end = total
	}

	response := ServiceListResponse{
		Services:   services[start:end],
		Total:      total,
		Page:       page,
		Limit:      limit,
		TotalPages: totalPages,
		Truncated:  truncated,
	}

	return NewSuccessResult(response, time.Since(startTime).Milliseconds())
}

// GetService returns details for a specific service
func GetService(payload map[string]any) CommandResult {
	startTime := time.Now()

	name := GetPayloadString(payload, "name", "")
	var err error
	name, err = validateServiceName(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	service, err := getServiceOS(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}
	serviceValue, _ := sanitizeServiceInfo(*service)

	return NewSuccessResult(serviceValue, time.Since(startTime).Milliseconds())
}

// StartService starts a stopped service
func StartService(payload map[string]any) CommandResult {
	startTime := time.Now()

	name := GetPayloadString(payload, "name", "")
	var err error
	name, err = validateServiceName(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	err = startServiceOS(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	result := map[string]any{
		"name":    name,
		"action":  "start",
		"success": true,
	}

	return NewSuccessResult(result, time.Since(startTime).Milliseconds())
}

// StopService stops a running service
func StopService(payload map[string]any) CommandResult {
	startTime := time.Now()

	name := GetPayloadString(payload, "name", "")
	var err error
	name, err = validateServiceName(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	if isAgentService(name) {
		return NewErrorResult(
			errorCodef(wire.ErrCodeProtectedService, "cannot stop the Breeze agent service — the device will go offline and become unreachable"),
			time.Since(startTime).Milliseconds(),
		)
	}
	if err := stopProtectedService(runtime.GOOS, name); err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	err = stopServiceOS(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	result := map[string]any{
		"name":    name,
		"action":  "stop",
		"success": true,
	}

	return NewSuccessResult(result, time.Since(startTime).Milliseconds())
}

// RestartService restarts a service
func RestartService(payload map[string]any) CommandResult {
	startTime := time.Now()

	name := GetPayloadString(payload, "name", "")
	var err error
	name, err = validateServiceName(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	if isAgentService(name) {
		return RestartAgentService(startTime)
	}

	err = restartServiceOS(name)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	result := map[string]any{
		"name":    name,
		"action":  "restart",
		"success": true,
	}

	return NewSuccessResult(result, time.Since(startTime).Milliseconds())
}
