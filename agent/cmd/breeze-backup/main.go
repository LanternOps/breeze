// Package main is the entry point for the breeze-backup helper binary.
// It is spawned on demand by the main breeze-agent when backup commands
// arrive, connects to the agent over IPC, and owns all heavy backup
// dependencies (cloud SDKs, VSS COM, MSSQL, Hyper-V).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/authstate"
	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/rebuild"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/spf13/cobra"
)

var version = "dev"

// newRootCmd builds a fresh command tree. main uses one per process; tests
// build their own so cobra flag state (--version, --protocol-info) cannot leak
// between runs on a shared package-level command (#11122).
func newRootCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "breeze-backup",
		Short: "Breeze RMM Backup Helper",
		Long:  "Backup helper binary spawned by the Breeze agent for backup operations.",
		RunE: func(cmd *cobra.Command, args []string) error {
			if protocolInfo {
				return printProtocolInfo(cmd.OutOrStdout())
			}
			runBackupHelper()
			return nil
		},
	}

	cmd.Flags().StringVar(&socketPath, "socket", "", "IPC socket path to connect to the main agent")
	cmd.Flags().BoolVar(&protocolInfo, backupipc.ProtocolInfoFlag, false, "print the storage protocol versions this helper implements as JSON and exit")

	// Stable, parseable `breeze-backup --version` output, mirroring the
	// watchdog's "Watchdog Version:" line (cmd/breeze-watchdog). The heartbeat's
	// installedBackupVersion() execs this binary and parses the same prefix.
	cmd.Version = version
	cmd.SetVersionTemplate("Breeze Backup Version: {{.Version}}\n")

	cmd.AddCommand(newBMRRecoverCommand())
	cmd.AddCommand(newRecoveryConsoleCommand())
	cmd.AddCommand(newRebuildCommand())
	cmd.AddCommand(newSnapshotDirCommand())
	return cmd
}

var socketPath string

// protocolInfo is set by --protocol-info.
var protocolInfo bool

// backupStopDrainTimeout bounds how long a targeted backup_stop waits for the
// cancelled workload to unwind before replying. Pinned below the agent's
// backup_stop forward timeout in backupipc so the stop itself never times out.
const backupStopDrainTimeout = backupipc.BackupStopDrainTimeout

type activeCommandCanceller struct {
	*commandTracking
	runResult *runDelivery
	stopped   *bool // set for one run once a backup_stop has reached it
}

type commandTracking struct {
	mu       sync.Mutex
	cancels  map[string]context.CancelFunc
	contexts map[string]context.Context
	// done is closed by the tracking cleanup once the command has fully
	// unwound, so a targeted backup_stop can join the run instead of
	// reporting "stopped" while VSS teardown or an upload is still in flight.
	done      map[string]chan struct{}
	seedStops map[chan struct{}]func()
	// stopAsked holds the commands that a backup_stop reached, by done.
	stopAsked map[chan struct{}]bool
}

func newActiveCommandCanceller() *activeCommandCanceller {
	return &activeCommandCanceller{commandTracking: &commandTracking{
		cancels:   make(map[string]context.CancelFunc),
		contexts:  make(map[string]context.Context),
		done:      make(map[string]chan struct{}),
		stopAsked: make(map[chan struct{}]bool),
	}}
}

// track registers commandID and returns its cancellable context. Calling it
// again for an id that is already tracked is intentional and re-entrant: the
// existing context is returned with a no-op cleanup, so the first tracker
// (the execution queue for queued workloads) keeps ownership of the lifetime.
func (c *activeCommandCanceller) track(commandID string) (context.Context, func()) {
	ctx, cleanup := c.commandTracking.track(commandID)
	if c.runResult != nil {
		ctx = context.WithValue(ctx, runResultKey{}, c.runResult)
	}
	if c.stopped == nil {
		return ctx, cleanup
	}
	return ctx, func() {
		c.noteStop(commandID)
		cleanup()
	}
}

// noteStop keeps for the run whether a backup_stop reached commandID. The
// tracking forgets it with the command.
func (c *activeCommandCanceller) noteStop(commandID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stopAsked[c.done[commandID]] {
		*c.stopped = true
	}
}

func (c *commandTracking) track(commandID string) (context.Context, func()) {
	c.mu.Lock()
	if ctx, exists := c.contexts[commandID]; exists {
		c.mu.Unlock()
		return ctx, func() {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	c.contexts[commandID] = ctx
	c.cancels[commandID] = cancel
	c.done[commandID] = done
	c.mu.Unlock()

	return ctx, func() {
		c.mu.Lock()
		delete(c.cancels, commandID)
		delete(c.contexts, commandID)
		delete(c.done, commandID)
		delete(c.stopAsked, done)
		c.mu.Unlock()
		cancel()
		close(done)
	}
}

// rebind replaces the context handed out for commandID with a derived one
// (the execution-guard context). ctx MUST descend from the tracked context so
// the registered cancel still propagates. Untracked ids are ignored.
func (c *activeCommandCanceller) rebind(commandID string, ctx context.Context) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, tracked := c.contexts[commandID]; !tracked {
		return
	}
	c.contexts[commandID] = ctx
}

// cancel aborts one tracked command and returns whether it was tracked.
func (c *activeCommandCanceller) cancel(commandID string) bool {
	stopped, _ := c.stopCommand(commandID, false)
	return stopped
}

// Select the stop action while holding the same lock used to register seed
// publication. Invoke it outside the lock, as with ordinary cancellation.
func (c *activeCommandCanceller) stopCommand(commandID string, checkpoint bool) (stopped, publishing bool) {
	c.mu.Lock()
	request := c.seedStops[c.done[commandID]]
	cancel := c.cancels[commandID]
	if cancel != nil {
		c.stopAsked[c.done[commandID]] = true
	}
	c.mu.Unlock()
	if checkpoint && request != nil {
		request()
		return true, true
	}
	if cancel == nil {
		return false, false
	}
	cancel()
	return true, false
}

// waitDone blocks until commandID's cleanup has run or timeout elapses.
// Returns true when the command fully unwound; false on timeout. An untracked
// id is already done.
func (c *activeCommandCanceller) waitDone(commandID string, timeout time.Duration) bool {
	c.mu.Lock()
	done := c.done[commandID]
	c.mu.Unlock()
	if done == nil {
		return true
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func (c *activeCommandCanceller) cancelAll() bool {
	return c.stopAll(false)
}

// Only backup_stop can ask a seed to publish. Losing IPC still cancels
// everything, including any checkpoint already being published.
func (c *activeCommandCanceller) stopAll(checkpoint bool) bool {
	c.mu.Lock()
	if len(c.cancels) == 0 {
		c.mu.Unlock()
		return false
	}

	var draining []chan struct{}
	cancels := make([]context.CancelFunc, 0, len(c.cancels))
	for id, cancel := range c.cancels {
		if checkpoint {
			c.stopAsked[c.done[id]] = true
		}
		if request := c.seedStops[c.done[id]]; checkpoint && request != nil {
			cancel = request
		} else if request != nil {
			draining = append(draining, c.done[id])
		}
		cancels = append(cancels, cancel)
	}
	c.mu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
	// During helper shutdown give active seeds time to remove their
	// in-flight markers. Bound the whole drain and never join ordinary runs.
	if len(draining) > 0 {
		timer := time.NewTimer(backupStopDrainTimeout)
		defer timer.Stop()
		for _, done := range draining {
			select {
			case <-done:
			case <-timer.C:
				slog.Warn("timed out draining seed commands on shutdown")
				return true
			}
		}
	}
	return true
}

func main() {
	if err := newRootCmd().Execute(); err != nil {
		os.Exit(1)
	}
}

// initLogging wires this process into the agent's logging stack: a rotating
// file at <logdir>/backup.log plus the shared log shipper.
//
// Until this existed, breeze-backup relied on the package-level slog default
// (stdout) and the backup packages used stdlib log.Printf (stderr). The agent
// spawns us with inherited stdio (sessionbroker/backup.go), which under a
// Windows service or a launchd daemon is NUL — so every line a backup run
// produced was discarded, on disk and over the wire alike. A multi-hour hung
// backup left three lines in agent.log and nothing else (#2790).
//
// Returns a close func the caller must run before exiting, including on the
// os.Exit paths below: the shipper batches on a 60s ticker and only drains on
// an explicit Stop, so skipping it loses whatever is buffered.
func initLogging(cfg *config.Config) func() {
	logDir := filepath.Dir(cfg.LogFile)
	_ = os.MkdirAll(logDir, 0700)

	var output io.Writer = os.Stdout
	if rw, err := logging.NewRotatingWriter(
		filepath.Join(logDir, "backup.log"),
		cfg.LogMaxSizeMB,
		cfg.LogMaxBackups,
	); err == nil {
		// Spawned from the service with no console, stdout is invalid — a
		// TeeWriter would abort the whole write on the stdout leg, so go
		// file-only unless we actually have a console.
		if hasConsole() {
			output = logging.TeeWriter(os.Stdout, rw)
		} else {
			output = rw
		}
	}
	logging.Init(cfg.LogFormat, cfg.LogLevel, output)

	// Go runtime panics bypass slog and would otherwise go to NUL under
	// the service. Keep a separate plain file: rotation could split the
	// trace. SetCrashOutput duplicates the handle for crashes only, leaving
	// ordinary stderr diagnostics out of the panic log.
	if pf, err := os.OpenFile(
		filepath.Join(logDir, "backup-panic.log"),
		os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600,
	); err == nil {
		err = debug.SetCrashOutput(pf, debug.CrashOptions{})
		_ = pf.Close()
		if err != nil {
			slog.Warn("Could not enable the backup crash log. Backup will continue without it.", "error", err)
		}
	}

	// We are spawned by the agent service and run as SYSTEM/root, so the full
	// config.Load already gave us the real agent credentials. Unlike the user
	// helper we don't need the helper-scoped token.
	if cfg.AgentID == "" || cfg.ServerURL == "" || cfg.AuthToken == "" {
		return func() {}
	}
	token := secmem.NewSecureString(cfg.AuthToken)
	cfg.AuthToken = ""
	logging.InitShipper(logging.ShipperConfig{
		ServerURL:    config.NewPersistedServerURLProvider("", cfg.ServerURL, 0),
		AgentID:      cfg.AgentID,
		AuthToken:    token,
		AgentVersion: version + "-backup",
		MinLevel:     cfg.LogShippingLevel,
		AuthMonitor:  authstate.NewMonitor(3),
		HTTPClient:   newShipperHTTPClient(),
		// Follows the agent's set_log_level override (#7416).
		LevelOverridePath: config.LogLevelOverridePath(),
	})
	return logging.StopShipper
}

func runBackupHelper() {
	agentHelper = true
	if socketPath == "" {
		socketPath = ipc.DefaultSocketPath()
	}

	// Config first: it carries the log file path, level and shipping
	// credentials, so there is nowhere useful to send a load failure until
	// after logging is up. Stash it and log once we can.
	cfg, cfgErr := config.Load("")
	if cfgErr != nil {
		cfg = config.Default()
	}
	helperAgentID = cfg.AgentID
	// The log shipper and the storage-session control client dial the
	// control plane through the shared ECH dialer.
	ech.Configure(cfg.ECH, cfg.ECHServerEnabled)

	stopLogging := initLogging(cfg)
	log := logging.L("backup-helper")
	if cfgErr != nil {
		log.Warn("failed to load config, using defaults", "error", cfgErr.Error())
	}
	// On an isolated Linux host the agent starts this helper in its own
	// cgroup, which carries the management-plane permit (backup server, log
	// shipping). The helper's own children must not share it.
	if err := procspawn.EnableInAgentCgroup(); err != nil {
		log.Error("cannot place backup child processes outside the agent cgroup", "error", err.Error())
	}
	// Beside the start: a large leftover takes longer than the agent waits for
	// this helper to connect.
	go backup.CleanupRestoreScratch(backupRestoreWorkRoot())
	helperStagingDir = resolveBackupStagingDir(cfg.BackupStagingDir)
	// #5460: a helper killed mid-export never ran its deferred cleanup; reclaim
	// those VM-sized dirs from every place they could have been staged.
	if n := sweepOrphanedHypervStagingAtStartup(helperStagingDir); n > 0 {
		log.Info("removed orphaned Hyper-V staging dirs", "count", n)
	}
	// #13227: a helper killed mid checkpoint backup left its checkpoint (and
	// perhaps the VM's checkpoint type) behind; the journal proves which.
	// Windows only, in the background (it can wait out a merge).
	startHypervCheckpointRecoveryAtStartup(log)
	// #13228: a helper killed mid checkpoint restore left a pinned VM folder
	// and staging folder; the restore journal says which, and whether the
	// imported VM verifies.
	startHypervRestoreRecoveryAtStartup(log)
	log.Info("breeze-backup starting",
		"version", version,
		"pid", os.Getpid(),
		"platform", runtime.GOOS,
		"logFile", filepath.Join(filepath.Dir(cfg.LogFile), "backup.log"),
		"logLevel", cfg.LogLevel,
	)

	// Connect to main agent via IPC
	conn, err := dialAgent(socketPath)
	if err != nil {
		log.Error("failed to connect to agent", "error", err.Error())
		stopLogging()
		os.Exit(1)
	}
	defer conn.Close()

	// Authenticate
	if err := authenticate(conn); err != nil {
		log.Error("authentication failed", "error", err.Error())
		stopLogging()
		os.Exit(1)
	}

	// Initialize backup manager
	mgr := initBackupManager(cfg)
	if err := agentYAMLBackupConfigError(cfg); err != nil {
		agentYAMLBackupDisabledReason = err.Error()
	}

	// Initialize vault if configured
	vaultState := initVaultState(cfg, mgr)
	vaultMgr := vaultState.Get()

	// Report capabilities
	caps := detectCapabilities()
	if vaultMgr != nil {
		caps.SupportsVault = true
	}
	if err := conn.SendTyped("caps", backupipc.TypeBackupReady, caps); err != nil {
		log.Error("failed to send capabilities", "error", err.Error())
		stopLogging()
		os.Exit(1)
	}

	// Set up signal handling
	ctx, cancel := context.WithCancel(context.Background())
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		log.Info("received shutdown signal")
		// Before cancel, so the notice precedes the connection's end and any
		// result the cancelled runs send (#13804).
		announceShutdownSignal(conn, shutdownNoticeWait)
		cancel()
	}()

	// Enter command loop with idle timeout
	idleTimeout := 30 * time.Minute
	commandLoop(ctx, conn, mgr, vaultState, idleTimeout)

	if mgr != nil {
		mgr.Stop()
	}
	log.Info("breeze-backup exiting")
	stopLogging()
}

func dialAgent(path string) (*ipc.Conn, error) {
	netConn, err := dialIPC(path)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", path, err)
	}
	return ipc.NewConn(netConn), nil
}

func authenticate(conn *ipc.Conn) error {
	pid := os.Getpid()
	sessionID := fmt.Sprintf("backup-%d", pid)

	selfHash, _ := computeSelfHash()

	req := ipc.AuthRequest{
		ProtocolVersion: ipc.ProtocolVersion,
		SessionID:       sessionID,
		PID:             pid,
		BinaryHash:      selfHash,
		HelperRole:      backupipc.HelperRoleBackup,
	}

	// Fill UID/SID based on platform
	fillPlatformIdentity(&req)

	if err := conn.SendTyped("auth", ipc.TypeAuthRequest, req); err != nil {
		return fmt.Errorf("send auth request: %w", err)
	}

	env, err := conn.Recv()
	if err != nil {
		return fmt.Errorf("recv auth response: %w", err)
	}
	if env.Type != ipc.TypeAuthResponse {
		return fmt.Errorf("expected auth_response, got %s", env.Type)
	}

	var resp ipc.AuthResponse
	if err := json.Unmarshal(env.Payload, &resp); err != nil {
		return fmt.Errorf("decode auth response: %w", err)
	}
	if !resp.Accepted {
		return fmt.Errorf("auth rejected: %s", resp.Reason)
	}

	// Decode hex session key and set it on the connection
	key, err := hex.DecodeString(resp.SessionKey)
	if err != nil {
		return fmt.Errorf("decode session key: %w", err)
	}
	conn.SetSessionKey(key)

	slog.Info("authenticated with agent", "sessionID", sessionID)
	return nil
}

// agentYAMLBackupConfigError reports why agent.yaml configures an S3 backup
// manager that cannot be built (#9441: an invalid backup_s3_prefix), or nil.
// It is derived from cfg alone so every consumer — initBackupManager, the
// vault's primary-provider choice, the "not configured" command answer —
// reaches the same verdict, including after a config reload.
func agentYAMLBackupConfigError(cfg *config.Config) error {
	if cfg == nil || !cfg.BackupEnabled || len(cfg.BackupPaths) == 0 || cfg.BackupProvider != "s3" {
		return nil
	}
	if _, err := providers.NormalizeKeyPrefix(cfg.BackupS3Prefix); err != nil {
		return fmt.Errorf("agent.yaml backup manager is disabled: backup_s3_prefix: %w", err)
	}
	return nil
}

// agentYAMLBackupDisabledReason is agentYAMLBackupConfigError's message for
// the startup config ("" = none), set by runBackupHelper. A command that
// needs the agent.yaml manager answers with it instead of the generic
// "backup not configured", which would be false.
var agentYAMLBackupDisabledReason string

func initBackupManager(cfg *config.Config) *backup.BackupManager {
	if cfg == nil || !cfg.BackupEnabled || len(cfg.BackupPaths) == 0 {
		return nil
	}

	var backupProvider providers.BackupProvider
	switch cfg.BackupProvider {
	case "s3":
		s3Provider := providers.NewS3Provider(
			cfg.BackupS3Bucket, cfg.BackupS3Region,
			cfg.BackupS3AccessKey, cfg.BackupS3SecretKey, "",
		)
		// #9441: backup_s3_prefix puts this manager's snapshots under
		// <prefix>/snapshots/, the layout the API uses for a prefixed
		// destination. An invalid prefix disables the manager instead of
		// writing at the bucket root, which the operator did not ask for.
		if err := s3Provider.SetKeyPrefix(cfg.BackupS3Prefix); err != nil {
			slog.Error("agent.yaml backup manager disabled: backup_s3_prefix is invalid", "error", err.Error())
			return nil
		}
		// agentYAMLBackupConfigError must agree with the check above.
		backupProvider = s3Provider
	default:
		localPath := cfg.BackupLocalPath
		if localPath == "" {
			localPath = config.GetDataDir() + "/backups"
		}
		backupProvider = providers.NewLocalProvider(localPath)
	}

	retention := cfg.BackupRetention
	if retention <= 0 {
		retention = 7
	}

	// Ensure the configured staging directory exists before use.
	stagingDir := resolveBackupStagingDir(cfg.BackupStagingDir)

	mgr := backup.NewBackupManager(backup.BackupConfig{
		Provider:           backupProvider,
		Paths:              cfg.BackupPaths,
		Retention:          retention,
		VSSEnabled:         cfg.BackupVSSEnabled,
		SystemStateEnabled: cfg.BackupSystemStateEnabled,
		// Capture NTFS permissions for both file and whole-machine backups.
		CaptureSecurityDescriptors: true,
		StagingDir:                 stagingDir,
		AgentID:                    cfg.AgentID,
		AgentVersion:               version,
	})

	return mgr
}

type vaultManagerRef struct {
	mu  sync.RWMutex
	mgr *backup.VaultManager
	// initErr is why a configured vault could not start; nil when the vault
	// is running or not configured.
	initErr error
}

func (r *vaultManagerRef) Get() *backup.VaultManager {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.mgr
}

func (r *vaultManagerRef) Set(mgr *backup.VaultManager) {
	r.mu.Lock()
	r.mgr = mgr
	r.initErr = nil
	r.mu.Unlock()
}

// SetStartupError records that the configured vault could not start.
func (r *vaultManagerRef) SetStartupError(err error) {
	r.mu.Lock()
	r.mgr = nil
	r.initErr = err
	r.mu.Unlock()
}

// StartupError returns why the configured vault could not start, if it could not.
func (r *vaultManagerRef) StartupError() error {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.initErr
}

// unavailableMessage is the command error for a missing vault manager.
func (r *vaultManagerRef) unavailableMessage() string {
	if err := r.StartupError(); err != nil {
		return "vault is configured but could not start: " + err.Error()
	}
	return "vault is not configured on this device"
}

func buildVaultManager(cfg *config.Config, mgr *backup.BackupManager) (*backup.VaultManager, error) {
	if cfg == nil || !cfg.VaultEnabled {
		return nil, nil
	}
	if cfg.VaultPath == "" {
		return nil, fmt.Errorf("vault path is required when vault is enabled")
	}

	var primary providers.BackupProvider
	if mgr != nil {
		primary = mgr.GetProvider()
	} else if err := agentYAMLBackupConfigError(cfg); err != nil {
		// The configured S3 primary was refused; a local primary would
		// silently sync the vault from the wrong storage.
		return nil, err
	} else {
		// Vault can still be initialized with a local provider for standalone use
		localPath := cfg.BackupLocalPath
		if localPath == "" {
			localPath = config.GetDataDir() + "/backups"
		}
		primary = providers.NewLocalProvider(localPath)
	}

	retention := cfg.VaultRetentionCount
	if retention <= 0 {
		retention = 3
	}

	return backup.NewVaultManager(backup.VaultConfig{
		VaultPath:      cfg.VaultPath,
		RetentionCount: retention,
		Enabled:        cfg.VaultEnabled,
	}, primary)
}

// initVaultState builds the vault manager. A configured vault that cannot
// start keeps its error, so vault commands report why instead of saying no
// vault is configured.
func initVaultState(cfg *config.Config, mgr *backup.BackupManager) *vaultManagerRef {
	state := &vaultManagerRef{}
	vm, err := buildVaultManager(cfg, mgr)
	if err != nil {
		slog.Warn("failed to init vault manager", "error", err.Error())
		state.SetStartupError(err)
		return state
	}
	state.Set(vm)
	if vm != nil {
		slog.Info("vault manager initialized", "path", cfg.VaultPath, "retention", cfg.VaultRetentionCount)
	}
	return state
}

func detectCapabilities() backupipc.BackupCapabilities {
	caps := backupipc.BackupCapabilities{
		SupportsSystemState: true,
		Providers:           []string{"local", "s3"},
	}
	if runtime.GOOS == "windows" {
		caps.SupportsVSS = true
		caps.SupportsMSSQL = true
		caps.SupportsHyperV = true
	}
	return caps
}

func commandLoop(ctx context.Context, conn *ipc.Conn, mgr *backup.BackupManager, vaultState *vaultManagerRef, idleTimeout time.Duration) {
	idleTimer := time.NewTimer(idleTimeout)
	defer idleTimer.Stop()
	var activeCommands atomic.Int64
	commandCanceller := newActiveCommandCanceller()
	queue := newBackupExecutionQueue()
	defer commandCanceller.cancelAll()

	for {
		select {
		case <-ctx.Done():
			return
		case <-idleTimer.C:
			if activeCommands.Load() > 0 {
				idleTimer.Reset(idleTimeout)
				continue
			}
			slog.Info("idle timeout reached, shutting down")
			return
		default:
		}

		// Non-blocking recv with short deadline
		conn.SetReadDeadline(time.Now().Add(1 * time.Second))
		env, err := conn.Recv()
		if err != nil {
			if isTimeoutError(err) {
				continue
			}
			slog.Error("IPC recv error", "error", err.Error())
			return
		}

		idleTimer.Reset(idleTimeout)

		switch env.Type {
		case backupipc.TypeBackupCommand:
			var req backupipc.BackupCommandRequest
			var ticket *backupExecutionTicket
			// Only queue-aware dispatches (QueueAsync) enter the FIFO. A server
			// without backup_queue_async sends SQL/Hyper-V synchronously with a
			// bounded round trip; parking those behind another workload would
			// time out the caller and then run the command anyway, orphaned.
			if json.Unmarshal(env.Payload, &req) == nil && req.QueueAsync && isBackupWorkload(req.CommandType) {
				ticket = admitBackupWorkload(queue, commandCanceller, req)
				if ticket == nil {
					// A retried envelope acknowledges the existing admission; it
					// must not execute or settle that command a second time.
					ack := backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"queued":true}`}
					if err := conn.SendTyped(env.ID, backupipc.TypeBackupResult, ack); err != nil {
						slog.Warn("failed to re-acknowledge duplicate backup admission", "commandId", req.CommandID, "error", err.Error())
					}
					continue
				}
			}
			activeCommands.Add(1)
			go func() {
				defer activeCommands.Add(-1)
				handleBackupCommand(conn, env, mgr, vaultState, commandCanceller, ticket)
			}()
		case backupipc.TypeBackupShutdown:
			slog.Info("received shutdown command")
			return
		case ipc.TypePing:
			if err := conn.SendTyped(env.ID, ipc.TypePong, nil); err != nil {
				slog.Error("IPC pong send failed, connection likely dead", "error", err.Error())
				return
			}
		}
	}
}

func handleBackupCommand(conn *ipc.Conn, env *ipc.Envelope, mgr *backup.BackupManager, vaultState *vaultManagerRef, commandCanceller *activeCommandCanceller, tickets ...*backupExecutionTicket) {
	// Release before anything can return: a ticket that is never released
	// wedges every later workload on this device.
	var ticket *backupExecutionTicket
	if len(tickets) > 0 {
		ticket = tickets[0]
	}
	if ticket != nil {
		defer ticket.release()
	}

	var req backupipc.BackupCommandRequest
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		sendError(conn, env.ID, "invalid request payload: "+err.Error())
		return
	}

	var delivery runDelivery
	start := time.Now()
	run := func() (result backupipc.BackupCommandResult) {
		stopped := false
		commandCanceller = &activeCommandCanceller{commandTracking: commandCanceller.commandTracking, stopped: &stopped}
		defer func() {
			commandCanceller.noteStop(req.CommandID)
			logUnfinishedRun(req, result, stopped, delivery.job, time.Since(start))
		}()
		if req.QueueAsync {
			sendBackupRunProgress(conn, req.CommandID, backupipc.BackupProgress{CommandID: req.CommandID, Phase: "queued"})
		}
		if ticket != nil {
			if err := ticket.wait(func() {
				if req.QueueAsync {
					sendBackupRunProgress(conn, req.CommandID, backupipc.BackupProgress{CommandID: req.CommandID, Phase: "queued"})
				}
			}); err != nil {
				if r, ok := hypervStoppedBeforeStart(req); ok {
					return r
				}
				return fail(err.Error())
			}
		}
		if ticket != nil {
			// Queued workloads also take the process-wide guard so they never
			// overlap a backup_run that reached RunBackupContext without a
			// ticket (it acquires the same guard internally). Synchronous
			// mssql/hyperv from a non-queue-aware server take neither the FIFO
			// nor the guard — the pre-queue behaviour, kept so their bounded
			// round trip never blocks. mssql is then not cancel-tracked;
			// hyperv tracks itself (runTrackedHyperv).
			ctx, cleanup := commandCanceller.track(req.CommandID)
			defer cleanup()
			ctx, release, err := backup.AcquireExecutionWithProgress(ctx, func() {
				sendBackupRunProgress(conn, req.CommandID, backupipc.BackupProgress{CommandID: req.CommandID, Phase: "queued"})
			})
			if err != nil {
				if r, ok := hypervStoppedBeforeStart(req); ok && ctx.Err() != nil {
					return r
				}
				return fail(err.Error())
			}
			defer release()
			start = time.Now()
			commandCanceller.rebind(req.CommandID, ctx)
		}
		if req.QueueAsync {
			sendBackupRunProgress(conn, req.CommandID, backupipc.BackupProgress{CommandID: req.CommandID, Phase: "starting"})
		}
		if isBackupWorkload(req.CommandType) {
			// Held from here, once the workload has left the queue, until it
			// returns (#12193).
			release := holdSystemAwakeForBackup(req.CommandID, req.CommandType)
			defer release()
		}
		if req.QueueAsync && (req.CommandType == "mssql_backup" || req.CommandType == "hyperv_backup") {
			// Native exports have no progress callback while their subprocess is
			// running. Keep their liveness/expectation alive until actual return.
			ticker := time.NewTicker(15 * time.Second)
			defer ticker.Stop()
			stop := startBackupHeartbeat(ticker.C, func() {
				sendBackupRunProgress(conn, req.CommandID, backupipc.BackupProgress{CommandID: req.CommandID, Phase: "executing"})
			})
			defer stop()
		}
		if req.CommandType == "backup_run" {
			// Direct and brokered managers both obtain their context through
			// track. Share cancellation state, but scope delivery to this call.
			commandCanceller.runResult = &delivery
		}
		return executeCommand(req, mgr, vaultState, conn, commandCanceller)
	}

	// Async backup_run: ack the request envelope immediately with
	// {"started":true} so the agent's forward wait (session.SendCommand)
	// returns in seconds instead of blocking on the full run, then keep
	// running the real backup and deliver the terminal result later as an
	// unsolicited envelope. Only ever set by the agent when the connected
	// server has advertised the backup_run_async capability — an old server
	// would otherwise parse this ack as a malformed terminal result, so this
	// branch must never fire unless req.Async was explicitly set upstream.
	if isBackupWorkload(req.CommandType) && req.Async {
		ack := backupipc.BackupCommandResult{CommandID: req.CommandID, Success: true, Stdout: `{"started":true}`}
		if req.QueueAsync {
			ack.Stdout = `{"queued":true}`
		}
		if err := conn.SendTyped(env.ID, backupipc.TypeBackupResult, ack); err != nil {
			slog.Error("failed to send backup ack", "commandId", req.CommandID, "error", err.Error())
			return
		}
		result := run()
		result.CommandID = req.CommandID
		result.DurationMs = time.Since(start).Milliseconds()
		// sendUnsolicitedResult bounds the payload before sending: an oversize
		// terminal result used to be dropped outright, leaving a SUCCEEDED
		// backup stuck `running` until the stale-backup reaper failed it
		// (#3001). Send failures are logged inside sendBackupResult under
		// component=backup so they ship server-side.
		_ = sendUnsolicitedResult(conn, req.CommandType, result, delivery.built)
		return
	}

	var result backupipc.BackupCommandResult
	if req.CommandType == "backup_restore" {
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		result = execBackupRestoreWithProgress(ctx, req.CommandID, req.Payload, mgr, vaultState, conn)
	} else if req.CommandType == "backup_verify" {
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		result = execBackupVerifyContext(ctx, req.CommandID, req.Payload, mgr, vaultState, conn, verifyRunBudgetFor(req.TimeoutMs))
	} else if req.CommandType == "backup_test_restore" {
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		result = execBackupTestRestoreContext(ctx, req.CommandID, req.Payload, mgr, vaultState, conn, verifyRunBudgetFor(req.TimeoutMs))
	} else {
		result = run()
	}
	result.CommandID = req.CommandID
	result.DurationMs = time.Since(start).Milliseconds()

	// Same oversize guard as the async path above: the synchronous reply is
	// what resolves the agent's pending request, so dropping it strands the
	// command until its forward wait times out (#3001).
	_ = sendBackupResultWithBuild(conn, env.ID, req.CommandType, result, delivery.built)
}

// sendUnsolicitedResult sends a terminal backup_result envelope that is not
// a reply to any pending request — used for the async backup_run flow's real
// result, delivered after the immediate ack. It mirrors how the ack/sync
// reply is sent but always with a fresh envelope ID (never env.ID / the
// request's CommandID), so it cannot match a still-pending entry in the
// broker's session.pending map and instead falls through
// dispatchHelperMessage to the heartbeat's unsolicited-result handler (see
// heartbeat.go, case backupipc.TypeBackupResult).
//
// It goes through sendBackupResult so the payload is bounded to the IPC frame
// first — see result_bounds.go and #3001.
func sendUnsolicitedResult(conn *ipc.Conn, commandType string, result backupipc.BackupCommandResult, built *builtRunResult) error {
	id := fmt.Sprintf("%s-final-%d", result.CommandID, time.Now().UnixNano())
	return sendBackupResultWithBuild(conn, id, commandType, result, built)
}

func executeCommand(req backupipc.BackupCommandRequest, mgr *backup.BackupManager, vaultState *vaultManagerRef, conn *ipc.Conn, commandCanceller *activeCommandCanceller) backupipc.BackupCommandResult {
	if req.CommandType == "backup_stop" {
		var payload struct {
			JobID string `json:"jobId"`
		}
		if err := json.Unmarshal(req.Payload, &payload); err != nil && len(req.Payload) > 0 {
			return fail("invalid backup_stop payload")
		}
		if payload.JobID != "" {
			// Join the run like the untargeted path's mgr.Stop() does, so the
			// server does not mark the row terminal while VSS teardown or an
			// in-flight upload is still writing. Native SQL exports cannot be
			// interrupted, and a stopped Hyper-V export can take minutes to
			// stop its VMMS job and restart a crash-mode VM, so the join is
			// bounded; "drained":false tells the caller the slot is still held.
			// The pause route sends reason "cancelled". The active slice
			// determines stop semantics regardless of the reason string.
			stopped, publishing := commandCanceller.stopCommand(payload.JobID, true)
			if publishing {
				return ok(`{"stopped":true,"drained":false}`)
			}
			drained := true
			if stopped {
				drained = commandCanceller.waitDone(payload.JobID, backupStopDrainTimeout)
				if !drained {
					slog.Warn("backup_stop: workload still unwinding after drain timeout", "jobId", payload.JobID)
				}
			}
			return ok(fmt.Sprintf(`{"stopped":%t,"drained":%t}`, stopped, drained))
		}
	}
	// A restore-shaped command carrying a storage session is served through
	// that session only — never through agent.yaml, a vault or a payload
	// providerConfig — whether or not an agent.yaml manager exists.
	if brokeredReadCommands[req.CommandType] {
		if result, handled := executeBrokeredRead(req, mgr, conn, commandCanceller); handled {
			return result
		}
	}
	// A backup carrying a write-scoped storage session writes through that
	// session only — never through agent.yaml storage or a payload
	// providerConfig.
	if brokeredWriteCommands[req.CommandType] {
		if result, handled := executeBrokeredWrite(req, conn, commandCanceller); handled {
			return result
		}
	}
	if req.CommandType == "backup_run" {
		payloadMgr, err := managerFromBackupRunPayload(req.Payload)
		if err != nil {
			return fail(err.Error())
		}
		if payloadMgr != nil {
			mgr = payloadMgr
		}
	}

	if mgr == nil {
		// Some commands don't need the manager (e.g., discovery, hardware profile)
		switch req.CommandType {
		case "hardware_profile":
			return execHardwareProfile()
		case "system_state_collect":
			return execSystemStateCollect()
		case "mssql_discover":
			return execMSSQLDiscover()
		case "hyperv_discover":
			return execHypervDiscover()
		case "vault_status":
			return execVaultStatus(vaultState)
		// #8385: the vault needs no agent.yaml backup manager.
		// buildVaultManager falls back to a LocalProvider primary, so a
		// policy-managed device (mgr == nil, the normal state) can still be
		// configured and synced.
		case "vault_sync":
			return execVaultSync(req.Payload, vaultState)
		case "vault_configure":
			return execVaultConfigure(req.Payload, nil, vaultState)
		case "bmr_recover":
			ctx, cleanup := commandCanceller.track(req.CommandID)
			defer cleanup()
			return execBMRRecover(ctx, req.Payload, nil)
		case "bare_metal_rebuild":
			// Token mode: the payload's recovery token is the provider, so
			// no agent.yaml manager is needed (same as bmr_recover).
			ctx, cleanup := commandCanceller.track(req.CommandID)
			defer cleanup()
			return execBareMetalRebuild(ctx, req.Payload, rebuild.Run)
		case "backup_verify":
			// Verify/test-restore build their read provider from the command
			// payload's providerConfig (restoreProviderForCommand), so they work
			// even with no agent.yaml manager. Route them here instead of falling
			// through to "backup not configured".
			return execBackupVerify(req.Payload, mgr, vaultState, verifyRunBudgetFor(req.TimeoutMs))
		case "backup_test_restore":
			return execBackupTestRestore(req.Payload, mgr, vaultState, verifyRunBudgetFor(req.TimeoutMs))
		case "backup_stop":
			// Server-dispatched backup_runs build ephemeral payload managers
			// tracked only by the canceller — a device with no agent.yaml
			// backup config still has runs to stop. Falling through to
			// "backup not configured" made Stop a silent no-op for every
			// policy-managed device.
			return ok(fmt.Sprintf(`{"stopped":%t}`, commandCanceller.stopAll(true)))
		// D20b item B: mssql_backup/hyperv_backup/mssql_restore/hyperv_restore/
		// mssql_verify used to fall straight through to the generic "backup not
		// configured on this device" below whenever the helper had no
		// agent.yaml manager — the NORMAL state for every policy-managed
		// device, since the API dispatches these on-demand and profile
		// commands with the destination baked into the payload instead
		// (managerFromBackupRunPayload does the equivalent for backup_run).
		// managerFromProviderPayload builds the same kind of ephemeral,
		// provider-only manager from THIS payload's provider+providerConfig.
		case "mssql_backup":
			payloadMgr, err := managerFromProviderPayload(req.Payload)
			if err != nil {
				return fail(err.Error())
			}
			if payloadMgr == nil {
				return fail("MSSQL backup requires a provider-backed backup destination, but the command payload carried no provider/providerConfig")
			}
			return execMSSQLBackup(req.Payload, payloadMgr)
		case "hyperv_backup":
			payloadMgr, err := managerFromProviderPayload(req.Payload)
			if err != nil {
				return fail(err.Error())
			}
			if payloadMgr == nil {
				return fail("Hyper-V backup requires a provider-backed backup destination, but the command payload carried no provider/providerConfig")
			}
			return runTrackedHyperv(req, commandCanceller, func(ctx context.Context) backupipc.BackupCommandResult {
				return execHypervBackup(ctx, req.Payload, payloadMgr)
			})
		case "mssql_restore":
			// execMSSQLRestore already tolerates a nil manager (mgr == nil
			// means no provider/staging base) and fails with the specific
			// "backup provider is required" from resolveMSSQLBackupArtifact —
			// no extra nil check needed here.
			payloadMgr, err := managerFromProviderPayload(req.Payload)
			if err != nil {
				return fail(err.Error())
			}
			return execMSSQLRestore(req.Payload, payloadMgr)
		case "hyperv_restore":
			payloadMgr, err := managerFromProviderPayload(req.Payload)
			if err != nil {
				return fail(err.Error())
			}
			if payloadMgr == nil {
				return fail("Hyper-V restore requires a provider-backed backup destination, but the command payload carried no provider/providerConfig")
			}
			return runTrackedHyperv(req, commandCanceller, func(ctx context.Context) backupipc.BackupCommandResult {
				return execHypervRestore(ctx, req.Payload, payloadMgr)
			})
		case "mssql_verify":
			// Same nil-tolerant handling as mssql_restore above.
			payloadMgr, err := managerFromProviderPayload(req.Payload)
			if err != nil {
				return fail(err.Error())
			}
			return execMSSQLVerify(req.Payload, payloadMgr)
		// D20c: hyperv_checkpoint/hyperv_vm_state don't take a *backup.BackupManager
		// at all — execHypervCheckpoint/execHypervVMState's signatures are
		// (payload json.RawMessage) only, unlike every other Hyper-V/MSSQL
		// command here. They still fell through to the generic "backup not
		// configured on this device" below because their command types were
		// never added to this switch, even though they need no manager/provider
		// to run — breaking VM start/stop/pause/resume and checkpoint
		// create/delete/apply for every policy-managed Hyper-V host (mgr == nil
		// is the normal state). mssql_discover/hyperv_discover are the same
		// kind of manager-less command and were already routed correctly above.
		case "hyperv_checkpoint":
			return execHypervCheckpoint(req.Payload)
		case "hyperv_vm_state":
			return execHypervVMState(req.Payload)
		default:
			if agentYAMLBackupDisabledReason != "" {
				return fail(agentYAMLBackupDisabledReason)
			}
			return fail("backup not configured on this device")
		}
	}

	switch req.CommandType {
	// Core backup operations
	case "backup_run":
		if err := applyCommandStorageEncryption(mgr.GetProvider(), req.Payload); err != nil {
			return fail(err.Error())
		}
		// Track this command with the canceller so backup_stop's cancelAll()
		// can abort the run even though mgr may be an ephemeral
		// payload-built manager that never goes through Stop() (see
		// managerFromBackupRunPayload above).
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		return runBackupRunCommand(ctx, req, mgr, vaultState, conn)
	case "backup_list":
		return marshalResult(backup.ListSnapshots(mgr.GetProvider()))
	case "backup_stop":
		cancelled := commandCanceller.stopAll(true)
		stopped := mgr.Stop()
		return ok(fmt.Sprintf(`{"stopped":%t}`, stopped || cancelled))
	case "backup_restore":
		return execBackupRestore(req.Payload, mgr, vaultState)
	case "backup_verify":
		return execBackupVerify(req.Payload, mgr, vaultState, verifyRunBudgetFor(req.TimeoutMs))
	case "backup_test_restore":
		return execBackupTestRestore(req.Payload, mgr, vaultState, verifyRunBudgetFor(req.TimeoutMs))
	case "backup_cleanup":
		return execBackupCleanup(req.Payload)

	// Vault operations
	case "vault_sync":
		return execVaultSync(req.Payload, vaultState)
	case "vault_status":
		return execVaultStatus(vaultState)
	case "vault_configure":
		return execVaultConfigure(req.Payload, mgr, vaultState)

	// VSS
	case "vss_status", "vss_writer_list":
		return execVSS(req.CommandType)

	// System state & BMR
	case "system_state_collect":
		return execSystemStateCollect()
	case "hardware_profile":
		return execHardwareProfile()
	case "bmr_recover":
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		return execBMRRecover(ctx, req.Payload, mgr)
	case "bare_metal_rebuild":
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		return execBareMetalRebuild(ctx, req.Payload, rebuild.Run)
	case "vm_restore_from_backup":
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		return execVMRestoreFromBackup(ctx, req.Payload, mgr)
	case "vm_instant_boot":
		ctx, cleanup := commandCanceller.track(req.CommandID)
		defer cleanup()
		return execInstantBoot(ctx, req.Payload, mgr)
	case "vm_restore_estimate":
		return execVMRestoreEstimate(req.Payload, mgr)

	// MSSQL
	case "mssql_discover":
		return execMSSQLDiscover()
	case "mssql_backup":
		return execMSSQLBackup(req.Payload, mgr)
	case "mssql_restore":
		return execMSSQLRestore(req.Payload, mgr)
	case "mssql_verify":
		return execMSSQLVerify(req.Payload, mgr)

	// Hyper-V
	case "hyperv_discover":
		return execHypervDiscover()
	case "hyperv_backup":
		return runTrackedHyperv(req, commandCanceller, func(ctx context.Context) backupipc.BackupCommandResult {
			return execHypervBackup(ctx, req.Payload, mgr)
		})
	case "hyperv_restore":
		return runTrackedHyperv(req, commandCanceller, func(ctx context.Context) backupipc.BackupCommandResult {
			return execHypervRestore(ctx, req.Payload, mgr)
		})
	case "hyperv_checkpoint":
		return execHypervCheckpoint(req.Payload)
	case "hyperv_vm_state":
		return execHypervVMState(req.Payload)

	default:
		return fail(fmt.Sprintf("unknown backup command: %s", req.CommandType))
	}
}

// runBackupRunCommand runs a backup_run through mgr (whose provider already
// carries the command's storage encryption) and reports its progress.
func runBackupRunCommand(ctx context.Context, req backupipc.BackupCommandRequest, mgr *backup.BackupManager, vaultState *vaultManagerRef, conn *ipc.Conn) backupipc.BackupCommandResult {
	excludes, err := parseBackupRunExcludes(req.Payload)
	if err != nil {
		return fail(err.Error())
	}
	// mgr here may be the ephemeral payload-built manager resolved above
	// (not the long-lived agent.yaml manager), so the progress fn is set
	// on it directly, right before the run that actually uses it.
	mgr.SetProgressFn(func(p backup.RunProgress) {
		sendBackupRunProgress(conn, req.CommandID, backupRunProgressFrame(req.CommandID, p))
	})
	completion := runCompletion{builder: runBuilder{commandID: req.CommandID}}
	job, runErr := mgr.RunBackupContext(backup.WithResultConsumer(ctx, completion.consume), excludes)
	// Auto-sync to vault after successful backup (async — don't block command response)
	source := mgr.GetProvider()
	built := completion.finish(job, runErr, func(id string) {
		autoSyncToVault(id, vaultState, conn, source)
	})
	if out, ok := ctx.Value(runResultKey{}).(*runDelivery); ok {
		out.built, out.job = &built, job
	}
	return built.result
}

// A streaming run calls consume before releasing its workspace. Retain only
// the fitted result so vault sync can start after the run has returned.
type runCompletion struct {
	builder runBuilder
	built   *builtRunResult
}

func (c *runCompletion) consume(job *backup.BackupJob, err error, index backup.ResultFileIndex) {
	if index != nil {
		built := c.builder.buildBackupRunResult(job, err, index)
		c.built = &built
	}
}

func (c *runCompletion) finish(job *backup.BackupJob, err error, syncVault func(string)) builtRunResult {
	if c.built == nil {
		// Today's run, an in-memory fallback, or an early error.
		return c.builder.finishBackupRun(job, err, syncVault)
	}
	c.built.startVaultSync(job, syncVault)
	return *c.built
}

// backupRunProgressFrame is the wire frame for one backup_run progress report.
func backupRunProgressFrame(commandID string, p backup.RunProgress) backupipc.BackupProgress {
	var covered *int64
	switch p.SeedPhase {
	case "inventorying", "seeding", "reconciling", "publishing":
		covered = &p.SeedBytesCovered
	}
	if p.SeedBytesCoveredCumulative || p.SeedBytesCovered != 0 {
		covered = &p.SeedBytesCovered
	}
	var filesOnly, inventoried *int64
	if p.SeedFilesInventoried != 0 || p.SeedEntriesInventoried != 0 {
		inventoried = &p.SeedFilesInventoried
	}
	if covered != nil {
		filesOnly = &p.SeedFilesCoveredOnly
	}
	phase := "uploading"
	if p.SeedPhase == "waiting_for_previous_writer" || p.SeedPhase == "scanning" {
		phase = p.SeedPhase
	}
	current, processed := p.BytesDone, int64(0)
	if p.UploadedBytes != nil {
		current, processed = *p.UploadedBytes, p.BytesDone
	}
	return backupipc.BackupProgress{
		CommandID: commandID, Phase: phase, Activity: p.Phase, WriterWaitUntil: p.WriterWaitUntil,
		Current: current, BytesProcessed: processed, Total: p.BytesTotal,
		FilesDone: p.FilesDone, FilesTotal: p.FilesTotal, PhaseFiles: p.PhaseFiles,
		// The resume/dedupe check counters (#11014): the server counts their
		// movement as progress, so a long check pass is not reaped as wedged.
		VerifiedFiles: p.VerifiedFiles, VerifiedBytes: p.VerifiedBytes,
		// Forwarded so the server records backup_jobs.snapshot_id mid-run
		// (#3006). Empty on pre-snapshot keepalives.
		SnapshotID: p.SnapshotID,
		SeedPhase:  p.SeedPhase, SeedFilesInventoried: inventoried, SeedEntriesInventoried: p.SeedEntriesInventoried,
		SeedBytesInventoried: p.SeedBytesInventoried, SeedInventoryComplete: p.SeedInventoryComplete,
		SeedFilesCovered: p.SeedFilesCovered, SeedFilesCoveredOnly: filesOnly,
		SeedBytesCovered: covered, SeedBytesCoveredCumulative: p.SeedBytesCoveredCumulative,
		SliceSecondsLeft: p.SliceSecondsLeft,
		SliceCallsLeft:   p.SliceCallsLeft,
		SliceObjectsLeft: p.SliceObjectsLeft,
		SliceStopReason:  p.SliceStopReason,
	}
}

// --- helpers ---

func ok(stdout string) backupipc.BackupCommandResult {
	return backupipc.BackupCommandResult{Success: true, Stdout: stdout}
}

func fail(msg string) backupipc.BackupCommandResult {
	return backupipc.BackupCommandResult{Success: false, Stderr: msg}
}

// marshalRunSummary only sees jobs without an inline file list.
func marshalRunSummary(job *backup.BackupJob, err error) backupipc.BackupCommandResult {
	job = withoutManifestTables(job)
	if err == nil {
		return marshalResult(job, nil)
	}
	result := fail(err.Error())
	if job == nil {
		return result
	}
	if data, merr := json.Marshal(job); merr == nil {
		result.Stdout = string(data)
	}
	return result
}

// failureBodyCarrier is a result whose body still travels with a failed
// command: Success stays false and Stderr carries the reason, so the server
// records the command and its restore job as failed, and the body adds the
// counts (files restored and failed) to that failure.
type failureBodyCarrier interface {
	CarryResultOnFailure() bool
}

func marshalResult(v any, err error) backupipc.BackupCommandResult {
	if err != nil {
		result := fail(err.Error())
		if carrier, ok := v.(failureBodyCarrier); ok && carrier.CarryResultOnFailure() {
			if data, merr := json.Marshal(v); merr == nil {
				result.Stdout = string(data)
			}
		}
		return result
	}
	data, merr := json.Marshal(v)
	if merr != nil {
		return fail(fmt.Sprintf("failed to marshal result: %v", merr))
	}
	return ok(string(data))
}

// --- infra helpers ---

func sendError(conn *ipc.Conn, id, msg string) {
	result := backupipc.BackupCommandResult{Success: false, Stderr: msg}
	_ = conn.SendTyped(id, backupipc.TypeBackupResult, result)
}

// sendBackupRunProgress sends a backup_run progress envelope to the agent
// over conn, mirroring how execBackupRestoreWithProgress sends restore
// progress. Send failures are log-only: progress is best-effort telemetry,
// never a reason to fail or abort the backup run itself.
func sendBackupRunProgress(conn *ipc.Conn, id string, progress backupipc.BackupProgress) {
	if conn == nil {
		return
	}
	if err := conn.SendTyped("", backupipc.TypeBackupProgress, progress); err != nil {
		slog.Warn("failed to send backup_run progress", "commandId", id, "error", err.Error())
	}
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	// The IPC layer wraps read errors (`ipc: read header: %w`), so a plain type
	// assertion misses the net-timeout / deadline-exceeded error underneath and
	// the command loop treats a routine 1s idle read-deadline as fatal, exiting
	// the helper ~1s after connecting. Unwrap the chain instead.
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr interface{ Timeout() bool }
	if errors.As(err, &netErr) {
		return netErr.Timeout()
	}
	return false
}

func computeSelfHash() (string, error) {
	exePath, err := os.Executable()
	if err != nil {
		return "", err
	}
	exePath, err = filepath.EvalSymlinks(exePath)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(exePath)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}
