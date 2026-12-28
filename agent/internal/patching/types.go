package patching

// AvailablePatch describes an update that can be installed.
type AvailablePatch struct {
	ID             string
	Provider       string
	Title          string
	Description    string
	Version        string
	Severity       string // critical, important, moderate, low, unknown
	SeveritySource string // SeveritySourceVendor, SeveritySourceDerived, or "" (no provenance; #9387)
	Category       string // security, system, application, driver, definitions, feature
	KBNumber       string // e.g. "KB5034441"
	Size           int64  // bytes
	IsDownloaded   bool
	RebootRequired bool
	ReleaseDate    string // ISO 8601 date
	UpdateType     string // "software", "driver", or "feature"
	// ReportedUpdateType is one of the ReportedUpdateType* constants, set only by
	// the Windows Update provider and reported to the API per device (#11073).
	// Empty means the provider has no such concept.
	ReportedUpdateType string
	// ReportedUpdateOwner is the vendor lane whose own update this is ("dell",
	// "surface", "hp", "lenovo"), or empty when no lane takes it (#11073).
	ReportedUpdateOwner string
	EulaAccepted        bool
	// Scope records the install scope the patch was discovered at, for
	// providers that can distinguish one (currently winget:
	// PatchScopeMachine vs PatchScopeUser). Empty means the provider has no
	// scope concept and the platform should treat the patch as machine-wide.
	Scope string
}

// Install scopes reported in AvailablePatch.Scope.
const (
	// PatchScopeMachine is a machine-wide (all users) install, discoverable
	// and remediable from the SYSTEM agent process.
	PatchScopeMachine = "machine"
	// PatchScopeUser is a per-user install, only visible from inside the
	// interactive user's session (#2727).
	PatchScopeUser = "user"
)

// InstalledPatch describes an update that is already installed.
type InstalledPatch struct {
	ID          string
	Provider    string
	Title       string
	Version     string
	KBNumber    string
	InstalledAt string // ISO 8601 date
	Category    string
}

// InstallResult captures the outcome of a patch installation.
type InstallResult struct {
	PatchID        string
	Provider       string
	RebootRequired bool
	Message        string
	ResultCode     int // WUA result code (2=succeeded, 3=succeeded with errors)
	HResult        int // HRESULT from WUA
	// Skipped marks an install that had nothing to do — the package is
	// already current, or the update is no longer offered (#6910). It is a
	// non-error outcome: the job records the item as skipped (visible, with
	// Message explaining why) and it never counts as a failure or an install.
	Skipped bool
	// SkipReason is one of the SkipReason* constants when Skipped is true.
	SkipReason string
}

// Reasons reported in InstallResult.SkipReason (#6910).
const (
	// SkipReasonAlreadyCurrent: the package is already at the newest version
	// its source offers (winget 0x8A15002B UPDATE_NOT_APPLICABLE).
	SkipReasonAlreadyCurrent = "already_current"
	// SkipReasonAlreadyInstalled: the update was installed between scan and
	// install (e.g. by Windows Update itself).
	SkipReasonAlreadyInstalled = "already_installed"
	// SkipReasonNotOffered: the update is no longer offered — superseded or
	// expired between scan and install (Defender definitions, KB2267602,
	// are republished several times a day).
	SkipReasonNotOffered = "not_offered"
	// SkipReasonVersionHeld: the version winget offers now is on the
	// command's held list, so nothing was installed (#14130).
	SkipReasonVersionHeld = "version_held"
	// SkipReasonVersionUnreadable: the command holds versions of this package
	// but the version winget offers could not be read, so the agent cannot
	// prove it is not a held one and installs nothing (#14130).
	SkipReasonVersionUnreadable = "version_unreadable"
)

// VerifiedInstaller is implemented by a provider that reads a package before
// and after installing it and classifies the result (#14130). The heartbeat
// uses it only when the server sent outcomeVerification >= 1.
type VerifiedInstaller interface {
	InstallVerified(VerifiedInstallRequest) VerifiedInstallResult
}

// PackageVerifier is what the verify_packages and repair_package handlers
// need from a provider (#14130).
type PackageVerifier interface {
	ReadPackage(id string) PackageRead
	SettleSnapshot(OutcomeSnapshot) VerifiedInstallResult
	RepairPackage(id, version string, held []string) VerifiedInstallResult
	DiscardSnapshot(OutcomeSnapshot) error
	Snapshots() SnapshotStore
}

// PatchProvider is implemented by platform-specific patch sources.
type PatchProvider interface {
	ID() string
	Name() string
	Scan() ([]AvailablePatch, error)
	Install(patchID string) (InstallResult, error)
	Uninstall(patchID string) error
	GetInstalled() ([]InstalledPatch, error)
}

// CompleteInstalledLister is implemented by a provider whose installed listing
// can be a complete one: everything currently installed from that provider,
// not a recent-history window and not a capped or partial sample. Only a
// complete listing lets the server mark installed rows the device no longer
// reports as missing (#14480).
//
// GetInstalledWithCompleteness is GetInstalled plus whether THIS run's listing
// is complete. A run the provider cannot vouch for (a cut-short command, rows
// it could not read, a capped list) returns its items with complete=false and
// no error, so an ordinary incomplete run is not reported as a failure.
type CompleteInstalledLister interface {
	GetInstalledWithCompleteness() (installed []InstalledPatch, complete bool, err error)
}
