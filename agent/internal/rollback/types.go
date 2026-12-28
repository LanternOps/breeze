package rollback

import (
	"context"
	"errors"
	"time"
)

type Component string

type ComponentVersion struct {
	Current string `json:"current"`
	Target  string `json:"target"`
}

type Artifact struct {
	Component      Component `json:"component"`
	CurrentVersion string    `json:"currentVersion"`
	TargetVersion  string    `json:"targetVersion"`
	DownloadURL    string    `json:"downloadUrl"`
	SHA256         string    `json:"sha256"`
	Size           int64     `json:"size"`
}

type Directive struct {
	SchemaVersion         int                         `json:"schemaVersion"`
	RollbackID            string                      `json:"rollbackId"`
	DeviceID              string                      `json:"deviceId"`
	OrgID                 string                      `json:"orgId"`
	Platform              string                      `json:"platform"`
	Architecture          string                      `json:"architecture"`
	CurrentVersion        string                      `json:"currentVersion"`
	TargetVersion         string                      `json:"targetVersion"`
	ComponentVersions     map[string]ComponentVersion `json:"componentVersions"`
	ReleaseManifest       string                      `json:"releaseManifest"`
	ManifestSignature     string                      `json:"manifestSignature"`
	ManifestSigningKeyID  string                      `json:"manifestSigningKeyId"`
	Artifacts             []Artifact                  `json:"artifacts"`
	Reason                string                      `json:"reason"`
	AuthorizedBy          string                      `json:"authorizedBy"`
	ApprovedAt            string                      `json:"approvedAt"`
	ExpiresAt             string                      `json:"expiresAt"`
	DirectiveSigningKeyID string                      `json:"directiveSigningKeyId"`
	DirectiveSignature    string                      `json:"directiveSignature"`
}

type Phase string

const (
	PhaseReceived         Phase = "received"
	PhaseDownloaded       Phase = "downloaded"
	PhaseVerified         Phase = "verified"
	PhaseStaged           Phase = "staged"
	PhaseSwapped          Phase = "swapped"
	PhaseRestartRequested Phase = "restart_requested"
	PhaseHealthy          Phase = "healthy"
	PhaseFailed           Phase = "failed"
	PhaseRecovered        Phase = "recovered"
)

type Observation struct {
	SchemaVersion     int               `json:"schemaVersion"`
	ObservationID     string            `json:"observationId"`
	RollbackID        string            `json:"rollbackId"`
	DeviceID          string            `json:"deviceId"`
	Phase             Phase             `json:"phase"`
	CurrentVersion    string            `json:"currentVersion"`
	ComponentVersions map[string]string `json:"componentVersions"`
	ObservedAt        time.Time         `json:"observedAt"`
	ErrorCode         string            `json:"errorCode,omitempty"`
}

type Backend interface {
	Prepare(context.Context, Directive) error
	Swap(context.Context, Directive) error
	Restart(context.Context, Directive) error
	Healthy(context.Context, Directive) (bool, error)
	Finalize(context.Context, Directive) error
	Recover(context.Context, Directive) error
	// SetAside moves the backend's own recovery files out of the way without
	// acting on them. Reconciliation calls it, instead of any other method,
	// when the recorded directive does not verify.
	SetAside(context.Context) error
}

// ErrRecoveryMaterialRejected is returned (wrapped) by a backend that refused
// to act on its recovery files because they do not match the verified
// directive; the files have been set aside.
var ErrRecoveryMaterialRejected = errors.New("rollback recovery files do not match the verified directive")

type Environment struct {
	DeviceID        string
	OrgID           string
	Platform        string
	Architecture    string
	CurrentVersion  string
	Now             func() time.Time
	VerifySignature func(keyID string, payload, signature []byte) error
	Backend         Backend
	// FolderRepaired reports whether this start's repair of the data folder
	// completed (Windows: the owner and access list of the folder and its
	// entries checked or repaired). In a start where it did not, the engine
	// reads and writes no rollback file: Reconcile, Execute and Acknowledge
	// return an error, PendingObservation returns nothing, Active reports
	// true (so no other update starts beside a rollback that may be
	// active), and a later start reconciles. Nil means no such repair applies here (Unix, where a take-back
	// that fails stops the agent before reconciliation runs).
	FolderRepaired func() bool
}
