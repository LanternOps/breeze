.PHONY: build-isolation-recovery build-isolation-recovery-linux build-isolation-recovery-windows build-isolation-recovery-darwin build build-agent build-yarac build-desktop-helper build-backup build-all build-all-agent build-all-desktop-helper build-all-backup build-windows-user-helper build-quick-support-windows test-quick-support-build build-winres build-windows-msi clean test install install-service uninstall-service dev-push dev-push-helper build-watchdog build-watchdog-linux build-watchdog-darwin build-watchdog-windows dev-push-watchdog dev-push-both

VERSION ?= 0.5.0
# Local-dev targets intentionally keep plain LDFLAGS (self-host by
# construction — no hostpolicy ldflags are ever injected here). Release
# builds go through agent/scripts/build-edition.sh instead, which adds the
# self-host/hosted-* edition rules on top of this same -X main.version= base.
LDFLAGS := -ldflags "-X main.version=$(VERSION)"

# Default build for current platform (agent + backup)
build: build-agent build-desktop-helper build-backup

build-agent:
	go build $(LDFLAGS) -o bin/breeze-agent ./cmd/breeze-agent

build-desktop-helper:
	go build $(LDFLAGS) -o bin/breeze-desktop-helper ./cmd/breeze-desktop-helper

build-backup:
	go build $(LDFLAGS) -o bin/breeze-backup ./cmd/breeze-backup

# breeze-yarac: YARA compile-policy CLI (validate/compile/scan/version) — the
# W03 server pre-check and the lab benchmark harness. Not shipped to agents.
build-yarac:
	CGO_ENABLED=0 go build $(LDFLAGS) -o bin/breeze-yarac ./cmd/breeze-yarac

# Local build targets only; distribution and signing remain activation gates.
build-isolation-recovery:
	go build $(LDFLAGS) -o bin/breeze-isolation-recovery ./cmd/breeze-isolation-recovery

build-isolation-recovery-linux:
	GOOS=linux GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-isolation-recovery-linux-amd64 ./cmd/breeze-isolation-recovery

build-isolation-recovery-windows:
	GOOS=windows GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-isolation-recovery-windows-amd64.exe ./cmd/breeze-isolation-recovery

# Unsigned: the pkg bundles a recovery binary only once release.yml signs and
# notarises one (activation gate).
build-isolation-recovery-darwin:
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-isolation-recovery-darwin-amd64 ./cmd/breeze-isolation-recovery
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-isolation-recovery-darwin-arm64 ./cmd/breeze-isolation-recovery

# Build for all platforms
build-all: build-all-agent build-all-desktop-helper build-all-backup

build-all-agent: build-linux build-darwin build-windows

build-all-desktop-helper:
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-desktop-helper-darwin-amd64 ./cmd/breeze-desktop-helper
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-desktop-helper-darwin-arm64 ./cmd/breeze-desktop-helper

build-all-backup:
	GOOS=linux GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-backup-linux-amd64 ./cmd/breeze-backup
	GOOS=linux GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-backup-linux-arm64 ./cmd/breeze-backup
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-backup-darwin-amd64 ./cmd/breeze-backup
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-backup-darwin-arm64 ./cmd/breeze-backup
	GOOS=windows GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-backup-windows-amd64.exe ./cmd/breeze-backup

build-linux:
	GOOS=linux GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-agent-linux-amd64 ./cmd/breeze-agent
	GOOS=linux GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-agent-linux-arm64 ./cmd/breeze-agent

build-darwin:
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-agent-darwin-amd64 ./cmd/breeze-agent
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-agent-darwin-arm64 ./cmd/breeze-agent

build-windows: build-windows-user-helper
	GOOS=windows GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-agent-windows-amd64.exe ./cmd/breeze-agent

# build-quick-support-windows builds the Windows Quick Support client (#14466):
# cmd/breeze-agent with the `quicksupport` build tag. It runs only `support`
# and leaves out network isolation (the Windows Filtering Platform backend) and
# management posture detection with its signature list. Same program and same
# embedded manifest as build-windows otherwise. Release builds use
# `scripts/build-edition.sh --component quick-support`.
build-quick-support-windows:
	GOOS=windows GOARCH=amd64 go build -tags quicksupport $(LDFLAGS) -o bin/breeze-quick-support-windows-amd64.exe ./cmd/breeze-agent

# test-quick-support-build proves the exclusion on real binaries: the Quick
# Support build must not contain the isolation and signature markers, and the
# normal agent build must still contain them.
test-quick-support-build:
	scripts/quick-support-build_test.sh

# build-windows-user-helper builds ./cmd/breeze-user-helper as a GUI-subsystem
# PE binary so the scheduled task that launches the user-helper at user logon
# does not allocate a visible console window. Console-subsystem binaries (the
# default `go build` output on Windows) get an attached console from the kernel
# whenever the Task Scheduler spawns them in a user session, regardless of the
# task XML <Hidden> flag. -H windowsgui flips the PE subsystem byte from 3 to 2;
# the kernel then allocates no console at all.
#
# cmd/breeze-user-helper is a thin wrapper over the same internal/agentapp code
# as cmd/breeze-agent — same program, same subcommands, same agent.yaml. It
# exists as a separate cmd package solely so it can embed an asInvoker manifest
# (see build-winres) instead of the agent's requireAdministrator one: the
# sessionbroker spawns it into the logged-in user's non-elevated session, where
# a requireAdministrator manifest makes CreateProcessAsUser fail with
# ERROR_ELEVATION_REQUIRED (#949 regression).
#
# The embedded manifest (rsrc_windows_amd64.syso from build-winres) also
# activates comctl32 v6, which the native prompt renderer's TaskDialogIndirect
# needs (#10190); without it every native prompt degrades to a message box.
# Refuse to build a helper without it.
build-windows-user-helper:
	@test -f cmd/breeze-user-helper/rsrc_windows_amd64.syso || { echo "cmd/breeze-user-helper/rsrc_windows_amd64.syso is missing: run 'make build-winres' first (the manifest selects comctl32 v6 for TaskDialogIndirect and asInvoker for #949)"; exit 1; }
	GOOS=windows GOARCH=amd64 go build -ldflags "-X main.version=$(VERSION) -H windowsgui" -o bin/breeze-user-helper-windows-amd64.exe ./cmd/breeze-user-helper

build-winres:
	@command -v go-winres >/dev/null 2>&1 || (echo "go-winres not found. Install with: go install github.com/tc-hib/go-winres@v0.3.3" && exit 1)
	# Embed VERSIONINFO + manifest + icon into every Windows binary we ship.
	#
	# Without an embedded FileVersion resource, MSI's FileTable default rule
	# ("preserve user-modified unversioned files") leaves an existing copy in
	# place on upgrade or reinstall whenever its on-disk hash differs from the
	# one captured at MSI build time. The install.log line we kept seeing was:
	#   File: C:\Program Files\Breeze\breeze-agent.exe;
	#   Won't Overwrite; Won't patch; Existing file is unversioned but modified.
	# Embedding a FileVersion flips MSI into normal "newer wins" semantics.
	# See issue #944.
	#
	# Implementation note: we use go-winres `simply` (CLI args) rather than
	# `make` + JSON because (a) .ico files work via --icon in simply mode but
	# not in JSON-mode RT_GROUP_ICON entries, and (b) one Makefile line per
	# binary keeps the source of truth here in the build file instead of
	# scattered across resources/winres-*.json. The five binaries map to:
	# breeze-agent.exe and breeze-user-helper.exe use `--manifest gui` for its
	# per-monitor-v2 DPI awareness: both host remote-desktop capture/input, and a
	# manifest fixes the process DPI mode before any code runs. The default
	# `cli` manifest is <dpiAware>true</dpiAware> (system), which silently
	# overrides internal/remote/desktop/dpi_windows.go and misplaces clicks on
	# mixed-scale monitors.
	#   breeze-agent.exe            - admin manifest (matches existing UAC)
	#   breeze-user-helper.exe      - per-user session, asInvoker (NOT admin: it
	#                                 is spawned with the user's filtered token,
	#                                 so an admin manifest => ELEVATION_REQUIRED)
	#   breeze-watchdog.exe         - service, asInvoker
	#   breeze-backup.exe           - launched by agent, asInvoker
	#   breeze-desktop-helper.exe   - per-user session, asInvoker, GUI manifest
	cd resources && go-winres simply --arch amd64 --no-suffix --manifest gui \
		--icon icon.ico --admin \
		--file-version $(VERSION) --product-version $(VERSION) \
		--product-name "Breeze RMM Agent" \
		--file-description "Breeze RMM Agent" \
		--copyright "Copyright (c) Breeze RMM" \
		--original-filename "breeze-agent.exe" \
		--out ../cmd/breeze-agent/rsrc_windows_amd64.syso
	cd resources && go-winres simply --arch amd64 --no-suffix --manifest gui \
		--icon icon.ico \
		--file-version $(VERSION) --product-version $(VERSION) \
		--product-name "Breeze RMM User Helper" \
		--file-description "Breeze RMM User Helper" \
		--copyright "Copyright (c) Breeze RMM" \
		--original-filename "breeze-user-helper.exe" \
		--out ../cmd/breeze-user-helper/rsrc_windows_amd64.syso
	cd resources && go-winres simply --arch amd64 --no-suffix \
		--icon icon.ico \
		--file-version $(VERSION) --product-version $(VERSION) \
		--product-name "Breeze RMM Watchdog" \
		--file-description "Breeze RMM Watchdog" \
		--copyright "Copyright (c) Breeze RMM" \
		--original-filename "breeze-watchdog.exe" \
		--out ../cmd/breeze-watchdog/rsrc_windows_amd64.syso
	cd resources && go-winres simply --arch amd64 --no-suffix \
		--icon icon.ico \
		--file-version $(VERSION) --product-version $(VERSION) \
		--product-name "Breeze RMM Backup Helper" \
		--file-description "Breeze RMM Backup Helper" \
		--copyright "Copyright (c) Breeze RMM" \
		--original-filename "breeze-backup.exe" \
		--out ../cmd/breeze-backup/rsrc_windows_amd64.syso
	cd resources && go-winres simply --arch amd64 --no-suffix --manifest gui \
		--icon icon.ico \
		--file-version $(VERSION) --product-version $(VERSION) \
		--product-name "Breeze RMM Desktop Helper" \
		--file-description "Breeze RMM Desktop Helper" \
		--copyright "Copyright (c) Breeze RMM" \
		--original-filename "breeze-desktop-helper.exe" \
		--out ../cmd/breeze-desktop-helper/rsrc_windows_amd64.syso

build-windows-msi: build-winres build-windows
ifeq ($(OS),Windows_NT)
	powershell -ExecutionPolicy Bypass -File installer/build-msi.ps1 -Version $(VERSION) -AgentExePath "$(CURDIR)\\bin\\breeze-agent-windows-amd64.exe" -OutputPath "$(CURDIR)\\..\\dist\\breeze-agent.msi"
else
	@echo "build-windows-msi must be run on Windows with wix + PowerShell installed."
	@echo "Run: pwsh -File agent/installer/build-msi.ps1 -Version $(VERSION) -AgentExePath agent/bin/breeze-agent-windows-amd64.exe -OutputPath dist/breeze-agent.msi"
	@exit 1
endif

clean:
	rm -rf bin/

test:
	go test -v ./...

# Install locally (requires sudo on Linux/macOS)
install: build
ifeq ($(OS),Windows_NT)
	copy bin\breeze-agent.exe "C:\Program Files\Breeze\breeze-agent.exe"
else
	sudo mkdir -p /usr/local/bin
	sudo cp bin/breeze-agent /usr/local/bin/breeze-agent
endif

# Install as system service (requires sudo)
install-service: build
ifeq ($(shell uname -s),Darwin)
	sudo bash scripts/install/install-darwin.sh
else ifeq ($(shell uname -s),Linux)
	sudo bash scripts/install/install-linux.sh
else
	@echo "Unsupported OS for service install. Use Windows Services manually."
endif

# Uninstall system service (requires sudo)
uninstall-service:
ifeq ($(OS),Windows_NT)
	@echo "Unsupported OS for service uninstall."
else
	sudo bash scripts/install/uninstall.sh
endif

# Development run
run:
	go run ./cmd/breeze-agent start

# Run user helper (for development)
run-user-helper:
	go run ./cmd/breeze-user-helper user-helper

# Install user helper service files (requires sudo on Linux/macOS)
install-user-helper:
ifeq ($(shell uname -s),Darwin)
	sudo cp service/launchd/com.breeze.agent-user.plist /Library/LaunchAgents/
	sudo chown root:wheel /Library/LaunchAgents/com.breeze.agent-user.plist
	sudo chmod 644 /Library/LaunchAgents/com.breeze.agent-user.plist
	@echo "LaunchAgent installed. Users will get the helper at next login."
else ifeq ($(shell uname -s),Linux)
	sudo mkdir -p /usr/lib/systemd/user
	sudo cp service/systemd/breeze-agent-user.service /usr/lib/systemd/user/
	sudo chmod 644 /usr/lib/systemd/user/breeze-agent-user.service
	sudo cp service/xdg/breeze-agent-user.desktop /etc/xdg/autostart/
	sudo chmod 644 /etc/xdg/autostart/breeze-agent-user.desktop
	@echo "Systemd user unit + XDG autostart installed."
	@echo "Users: systemctl --user enable breeze-agent-user"
else
	@echo "Windows: run scripts/install/install-windows.ps1 as Administrator"
endif

# Run IPC + session broker tests
test-ipc:
	go test -v -count=1 ./internal/ipc/... ./internal/sessionbroker/... ./internal/userhelper/...

# Update dependencies
deps:
	go mod tidy
	go mod download

# Format code
fmt:
	go fmt ./...

# Lint
lint:
	golangci-lint run

# Dev push: build + upload to API + trigger agent update
# Usage: make dev-push [DEVICE=<deviceId>] [API_URL=...] [AUTH_TOKEN=...]
# Reads defaults from ../.env.dev if present. AUTH_TOKEN accepts JWT or API key (brz_...).
#
# Optional macOS code signing for TCC permission persistence:
#   Set CODESIGN_IDENTITY (or BREEZE_CODESIGN_IDENTITY in .env.dev) to a
#   self-signed cert in your login keychain. The dev-push targets will sign
#   the built binary with that identity before uploading. As long as the same
#   identity is used across builds, macOS will treat all dev pushes as the
#   "same app" and TCC grants persist across iterations.
#
#   Darwin dev pushes are ALWAYS signed: without CODESIGN_IDENTITY the binary is
#   ad-hoc signed instead, because the agent refuses to install a macOS binary
#   that fails `codesign --verify` (#3458). Ad-hoc identities differ per build,
#   so TCC grants are re-prompted on every push until you set an identity.
#
#   Setup:
#     1. Keychain Access > Certificate Assistant > Create a Certificate
#        Name: BreezeDevSigning, Identity Type: Self Signed Root, Type: Code Signing
#     2. Export the certificate (.cer, public key only) and install on the
#        target Mac in System keychain, set Code Signing trust to Always Trust
#     3. CODESIGN_IDENTITY=BreezeDevSigning make dev-push-helper DEVICE=...
#
-include ../.env.dev
DEVICE ?= $(BREEZE_DEV_DEVICE)
AUTH_TOKEN ?= $(BREEZE_API_KEY)
API_URL ?= $(or $(BREEZE_API_URL),http://localhost:3001)
CODESIGN_IDENTITY ?= $(BREEZE_CODESIGN_IDENTITY)
# Optional override to skip the device GET query (which requires JWT auth and
# rejects API keys). Format: <goos>/<goarch>, e.g. darwin/arm64
PLATFORM ?= $(BREEZE_DEV_PLATFORM)
dev-push:
ifndef DEVICE
	$(error DEVICE is required. Set BREEZE_DEV_DEVICE in ../.env.dev or pass DEVICE=<id>)
endif
ifndef AUTH_TOKEN
	$(error AUTH_TOKEN is required. Set BREEZE_API_KEY in ../.env.dev or pass AUTH_TOKEN=<key>)
endif
	$(eval DEV_VERSION := dev-$(shell date +%s))
	$(eval AUTH_HEADER := $(if $(filter brz_%,$(AUTH_TOKEN)),X-API-Key: $(AUTH_TOKEN),Authorization: Bearer $(AUTH_TOKEN)))
	@if [ -z "$(PLATFORM)" ]; then echo "Querying device platform..."; else echo "Using PLATFORM=$(PLATFORM)"; fi
	$(eval PLATFORM := $(if $(PLATFORM),$(PLATFORM),$(shell curl -sf "$(API_URL)/api/v1/devices/$(DEVICE)" -H "$(AUTH_HEADER)" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); os_map={'windows':'windows','macos':'darwin','linux':'linux'}; print(os_map.get(d.get('osType','linux'),'linux')+'/'+d.get('architecture','amd64'))" 2>/dev/null || echo "")))
ifeq ($(PLATFORM),)
	$(error Failed to query device platform from API. Set PLATFORM=darwin/arm64 (or similar) to override.)
endif
	$(eval TARGET_GOOS := $(word 1,$(subst /, ,$(PLATFORM))))
	$(eval TARGET_GOARCH := $(word 2,$(subst /, ,$(PLATFORM))))
	$(eval BUILD_GOOS := $(shell go env GOOS))
	$(eval BUILD_GOARCH := $(shell go env GOARCH))
	$(eval CGO_FLAG := $(if $(and $(filter $(BUILD_GOOS),$(TARGET_GOOS)),$(filter $(BUILD_GOARCH),$(TARGET_GOARCH))),,CGO_ENABLED=0))
	@echo "Building for $(TARGET_GOOS)/$(TARGET_GOARCH) version=$(DEV_VERSION) (cgo=$(if $(CGO_FLAG),off,on))..."
	GOOS=$(TARGET_GOOS) GOARCH=$(TARGET_GOARCH) $(CGO_FLAG) go build -ldflags "-X main.version=$(DEV_VERSION)" -o bin/breeze-agent-dev ./cmd/breeze-agent
	@if [ "$(TARGET_GOOS)" = "darwin" ]; then \
		if ! command -v codesign >/dev/null 2>&1; then \
			echo "WARNING: codesign not found on this host; the darwin dev binary will be unsigned"; \
			echo "  and the agent will REFUSE to install it (see #3458). Build the push from a Mac."; \
		elif [ -n "$(CODESIGN_IDENTITY)" ]; then \
			echo "Codesigning with identity '$(CODESIGN_IDENTITY)'..."; \
			codesign --force --sign "$(CODESIGN_IDENTITY)" --options runtime --timestamp=none --entitlements dev-entitlements.plist bin/breeze-agent-dev; \
		else \
			echo "CODESIGN_IDENTITY not set - ad-hoc signing the dev binary."; \
			echo "  The agent refuses to install a macOS binary that fails 'codesign --verify' (#3458),"; \
			echo "  and a cross-compiled darwin/amd64 build carries no signature at all, so signing"; \
			echo "  here is what makes the push installable. Ad-hoc identities change on every build,"; \
			echo "  so macOS re-prompts for Screen Recording / Accessibility / Full Disk Access after"; \
			echo "  each push - set CODESIGN_IDENTITY (see the comment above this target) to keep them."; \
			codesign --force --sign - bin/breeze-agent-dev; \
		fi; \
	fi
	@echo "Uploading binary to API..."
	@curl -sf -X POST "$(API_URL)/api/v1/dev/push" \
		-H "$(AUTH_HEADER)" \
		-F "agentId=$(DEVICE)" \
		-F "version=$(DEV_VERSION)" \
		-F "binary=@bin/breeze-agent-dev" | python3 -m json.tool
	@echo "Dev push complete — agent will restart with $(DEV_VERSION)"

# Watchdog targets
build-watchdog:
	go build $(LDFLAGS) -o bin/breeze-watchdog ./cmd/breeze-watchdog

build-watchdog-linux:
	GOOS=linux GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-watchdog-linux-amd64 ./cmd/breeze-watchdog
	GOOS=linux GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-watchdog-linux-arm64 ./cmd/breeze-watchdog

build-watchdog-darwin:
	GOOS=darwin GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-watchdog-darwin-amd64 ./cmd/breeze-watchdog
	GOOS=darwin GOARCH=arm64 go build $(LDFLAGS) -o bin/breeze-watchdog-darwin-arm64 ./cmd/breeze-watchdog

build-watchdog-windows:
	GOOS=windows GOARCH=amd64 go build $(LDFLAGS) -o bin/breeze-watchdog-windows-amd64.exe ./cmd/breeze-watchdog

# Dev push watchdog: build + upload watchdog binary to API + trigger watchdog update
# Usage: make dev-push-watchdog [DEVICE=<deviceId>] [API_URL=...] [AUTH_TOKEN=...]
dev-push-watchdog:
ifndef DEVICE
	$(error DEVICE is required. Set BREEZE_DEV_DEVICE in ../.env.dev or pass DEVICE=<id>)
endif
ifndef AUTH_TOKEN
	$(error AUTH_TOKEN is required. Set BREEZE_API_KEY in ../.env.dev or pass AUTH_TOKEN=<key>)
endif
	$(eval DEV_VERSION := dev-$(shell date +%s))
	$(eval AUTH_HEADER := $(if $(filter brz_%,$(AUTH_TOKEN)),X-API-Key: $(AUTH_TOKEN),Authorization: Bearer $(AUTH_TOKEN)))
	@if [ -z "$(PLATFORM)" ]; then echo "Querying device platform..."; else echo "Using PLATFORM=$(PLATFORM)"; fi
	$(eval PLATFORM := $(if $(PLATFORM),$(PLATFORM),$(shell curl -sf "$(API_URL)/api/v1/devices/$(DEVICE)" -H "$(AUTH_HEADER)" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); os_map={'windows':'windows','macos':'darwin','linux':'linux'}; print(os_map.get(d.get('osType','linux'),'linux')+'/'+d.get('architecture','amd64'))" 2>/dev/null || echo "")))
ifeq ($(PLATFORM),)
	$(error Failed to query device platform from API. Set PLATFORM=darwin/arm64 (or similar) to override.)
endif
	$(eval TARGET_GOOS := $(word 1,$(subst /, ,$(PLATFORM))))
	$(eval TARGET_GOARCH := $(word 2,$(subst /, ,$(PLATFORM))))
	$(eval BUILD_GOOS := $(shell go env GOOS))
	$(eval BUILD_GOARCH := $(shell go env GOARCH))
	$(eval CGO_FLAG := $(if $(and $(filter $(BUILD_GOOS),$(TARGET_GOOS)),$(filter $(BUILD_GOARCH),$(TARGET_GOARCH))),,CGO_ENABLED=0))
	@echo "Building watchdog for $(TARGET_GOOS)/$(TARGET_GOARCH) version=$(DEV_VERSION) (cgo=$(if $(CGO_FLAG),off,on))..."
	GOOS=$(TARGET_GOOS) GOARCH=$(TARGET_GOARCH) $(CGO_FLAG) go build -ldflags "-X main.version=$(DEV_VERSION)" -o bin/breeze-watchdog-dev ./cmd/breeze-watchdog
	@if [ "$(TARGET_GOOS)" = "darwin" ]; then \
		if ! command -v codesign >/dev/null 2>&1; then \
			echo "WARNING: codesign not found on this host; the darwin watchdog dev binary will be unsigned"; \
			echo "  and the updater will REFUSE to install it (see #3458). Build the push from a Mac."; \
		elif [ -n "$(CODESIGN_IDENTITY)" ]; then \
			echo "Codesigning with identity '$(CODESIGN_IDENTITY)'..."; \
			codesign --force --sign "$(CODESIGN_IDENTITY)" --options runtime --timestamp=none --entitlements dev-entitlements.plist bin/breeze-watchdog-dev; \
		else \
			echo "CODESIGN_IDENTITY not set - ad-hoc signing the watchdog dev binary (see the dev-push comment)."; \
			codesign --force --sign - bin/breeze-watchdog-dev; \
		fi; \
	fi
	@echo "Uploading watchdog binary to API..."
	@curl -sf -X POST "$(API_URL)/api/v1/dev/push" \
		-H "$(AUTH_HEADER)" \
		-F "agentId=$(DEVICE)" \
		-F "version=$(DEV_VERSION)" \
		-F "component=watchdog" \
		-F "binary=@bin/breeze-watchdog-dev" | python3 -m json.tool
	@echo "Dev push watchdog complete — watchdog will restart with $(DEV_VERSION)"

# Dev push both agent and watchdog in sequence
dev-push-both: dev-push dev-push-watchdog

# Dev push desktop helper: build + upload desktop-helper binary to API + trigger helper replacement
# Usage: make dev-push-helper [DEVICE=<deviceId>] [API_URL=...] [AUTH_TOKEN=...]
# macOS-only (desktop-helper binary only exists as a separate process on darwin).
dev-push-helper:
ifndef DEVICE
	$(error DEVICE is required. Set BREEZE_DEV_DEVICE in ../.env.dev or pass DEVICE=<id>)
endif
ifndef AUTH_TOKEN
	$(error AUTH_TOKEN is required. Set BREEZE_API_KEY in ../.env.dev or pass AUTH_TOKEN=<key>)
endif
	$(eval DEV_VERSION := dev-$(shell date +%s))
	$(eval AUTH_HEADER := $(if $(filter brz_%,$(AUTH_TOKEN)),X-API-Key: $(AUTH_TOKEN),Authorization: Bearer $(AUTH_TOKEN)))
	@if [ -z "$(PLATFORM)" ]; then echo "Querying device platform..."; else echo "Using PLATFORM=$(PLATFORM)"; fi
	$(eval PLATFORM := $(if $(PLATFORM),$(PLATFORM),$(shell curl -sf "$(API_URL)/api/v1/devices/$(DEVICE)" -H "$(AUTH_HEADER)" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); os_map={'windows':'windows','macos':'darwin','linux':'linux'}; print(os_map.get(d.get('osType','linux'),'linux')+'/'+d.get('architecture','amd64'))" 2>/dev/null || echo "")))
ifeq ($(PLATFORM),)
	$(error Failed to query device platform from API. Set PLATFORM=darwin/arm64 (or similar) to override.)
endif
	$(eval TARGET_GOOS := $(word 1,$(subst /, ,$(PLATFORM))))
	$(eval TARGET_GOARCH := $(word 2,$(subst /, ,$(PLATFORM))))
	@if [ "$(TARGET_GOOS)" != "darwin" ]; then echo "ERROR: dev-push-helper only supports darwin targets; got $(TARGET_GOOS)" >&2; exit 1; fi
	$(eval BUILD_GOOS := $(shell go env GOOS))
	$(eval BUILD_GOARCH := $(shell go env GOARCH))
	$(eval CGO_FLAG := $(if $(and $(filter $(BUILD_GOOS),$(TARGET_GOOS)),$(filter $(BUILD_GOARCH),$(TARGET_GOARCH))),,CGO_ENABLED=0))
	@echo "Building desktop-helper for $(TARGET_GOOS)/$(TARGET_GOARCH) version=$(DEV_VERSION) (cgo=$(if $(CGO_FLAG),off,on))..."
	GOOS=$(TARGET_GOOS) GOARCH=$(TARGET_GOARCH) $(CGO_FLAG) go build -ldflags "-X main.version=$(DEV_VERSION)" -o bin/breeze-desktop-helper-dev ./cmd/breeze-desktop-helper
ifneq ($(CODESIGN_IDENTITY),)
	@echo "Codesigning with identity '$(CODESIGN_IDENTITY)'..."
	codesign --force --sign "$(CODESIGN_IDENTITY)" --options runtime --timestamp=none --entitlements dev-entitlements.plist bin/breeze-desktop-helper-dev
endif
	@echo "Uploading desktop-helper binary to API..."
	@curl -sf -X POST "$(API_URL)/api/v1/dev/push" \
		-H "$(AUTH_HEADER)" \
		-F "agentId=$(DEVICE)" \
		-F "version=$(DEV_VERSION)" \
		-F "component=desktop-helper" \
		-F "binary=@bin/breeze-desktop-helper-dev" | python3 -m json.tool
	@echo "Dev push desktop-helper complete — helper will be kickstarted with $(DEV_VERSION)"
