package agentapp

import (
	"crypto/tls"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/mtls"
)

// startupClientCertSource builds the process's single mTLS client certificate
// holder (#14579). The heartbeat, the WebSocket, the UniFi collector client
// and the workspace-index client all read it, and the heartbeat stores each
// confirmed renewal (or recovery) in it. template (nil in production) carries
// the other TLS settings.
//
// The holder starts empty, so those clients present no certificate, when none
// is configured, when the key is missing, when it fails to parse, and when it
// has expired.
func startupClientCertSource(cfg *config.Config, template *tls.Config) *mtls.ClientCertSource {
	src := mtls.NewClientCertSource(template)
	if cfg.MtlsCertPEM == "" {
		return src
	}
	if mtls.IsExpired(cfg.MtlsCertExpires) {
		// FINAL-REVIEW I2: this used to synchronously call the LEGACY
		// bearer-only RenewCert here, with no recovery proof. That request
		// is denied outright under AGENT_MTLS_BINDING_MODE=enforce (an
		// expired active row requires a valid proof — see
		// evaluateRenewalAuthorization), and it also bypassed the
		// two-phase pending/confirm protocol and its durable staging
		// entirely, so a crash mid-renewal could strand a real Cloudflare
		// certificate with no local record.
		//
		// Renewal is now owned solely by the heartbeat's
		// maybeSelfInitiateCertRenewal, which runs at Start() and on every
		// tick: it presents the current certificate when it is still
		// valid, builds a proof-of-possession from the expired
		// certificate's private key when it is not, and stages the result
		// durably before confirming. Startup only needs to avoid loading a
		// dead certificate into the holder, so the agent runs bearer-only
		// for at most one tick while that completes. The recovered
		// certificate lands in this same holder, so every client starts
		// presenting it then.
		//
		// The certificate and key are deliberately LEFT IN PLACE rather
		// than cleared: the expired certificate's private key is the
		// input to the recovery proof, and MtlsCertPEM/MtlsCertExpires
		// are what tell the heartbeat there IS an identity to recover.
		// Clearing either (as this path used to, on renewal failure)
		// destroys the only thing that can re-establish this device's
		// identity and silently downgrades it to bearer-only forever.
		// Only the holder is left empty, so the expired certificate is
		// never presented in a handshake.
		log.Warn("mTLS certificate expired; running bearer-only until the heartbeat's recovery renewal completes",
			"expires", cfg.MtlsCertExpires)
		return src
	}
	if cfg.MtlsKeyPEM == "" {
		log.Warn("mTLS certificate is configured without its private key; continuing without mTLS")
		return src
	}
	if err := src.StorePEM(cfg.MtlsCertPEM, cfg.MtlsKeyPEM); err != nil {
		log.Error("failed to load mTLS certificate, continuing without mTLS", "error", err.Error())
		return src
	}
	log.Info("mTLS client certificate loaded")
	return src
}
