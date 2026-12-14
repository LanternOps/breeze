package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/promptidentity"
	"github.com/breeze-rmm/agent/internal/userhelper"
)

// MSP identity (#10190 W03, spec §3.6).
//
// Response: promptIdentity is decoded on its own (a malformed block is
// logged and ignored; the rest of the response still applies). It is
// applied first in processHeartbeatResponse: a scopeId change purges the
// prompt-list entries created under the old scope and replaces the identity
// before anything else from that heartbeat runs. When the announced logo
// differs from the stored one, its bytes are fetched over the agent's
// authenticated API channel, in the background; the last-known logo stays
// in force until the new one verifies.
//
// Request: promptIdentityProtocolVersion = 1 asks for the base block;
// Support and tray icon each have an independent version-1 capability.

const (
	promptAssetFetchTimeout = 30 * time.Second
	// promptAssetRetryAfter spaces out retries of an asset that failed to fetch
	// or verify (the next heartbeat after it retries).
	promptAssetRetryAfter = 5 * time.Minute
)

type promptAssetFetchState struct {
	mu        sync.Mutex
	inflight  bool
	failedSha string
	failedAt  time.Time
	lastErr   string
}

// startPromptAssetFetch runs a branding asset fetch; tests make it synchronous.
var startPromptAssetFetch = func(f func()) { go f() }

// osUILocale is the machine's UI language as the agent process sees it
// (SYSTEM / root), probed once: the prompt host's fallback for a renderer
// that reported none.
var osUILocale = sync.OnceValue(userhelper.ProbeUILocale)

// initPromptIdentity opens the identity cache under dataDir.
func (h *Heartbeat) initPromptIdentity(dataDir string) {
	h.promptIdentity = promptidentity.Open(dataDir, promptidentity.Options{
		Fetch:         h.fetchPromptLogo,
		FetchTrayIcon: h.fetchPromptTrayIcon,
		OnScopeChange: h.purgePromptScope,
	})
}

// purgePromptScope takes down everything created under an MSP scope the
// device has left (org move, partner change, re-enrolment), before anything
// else from that heartbeat applies (it runs inside promptidentity Apply):
// first the prompts still open in the prompt host — closed on every renderer
// with the agent close reason withdrawn, because the old MSP no longer asks
// anything of this device (resolved would claim a decision, superseded a
// replacement, fenced a renderer move) — then the persisted list entries.
func (h *Heartbeat) purgePromptScope(old string) {
	if h.promptHost != nil {
		if n := h.promptHost.CloseScope(old, ipc.PromptCloseWithdrawn); n > 0 {
			log.Info("MSP identity scope changed; withdrew open prompts of the old scope", "closed", n)
		}
	}
	if h.promptListStore == nil {
		return
	}
	n := h.promptListStore.PurgeScope(old)
	log.Info("MSP identity scope changed; purged prompt list entries of the old scope", "purged", n)
}

// applyPromptIdentity applies the response's promptIdentity block.
func (h *Heartbeat) applyPromptIdentity(resp *HeartbeatResponse) {
	if h.promptIdentity == nil || resp == nil {
		return
	}
	block, err := promptidentity.DecodeBlock(resp.PromptIdentity)
	if err == nil {
		var changed bool
		changed, _, err = h.promptIdentity.Apply(block)
		if changed && h.promptHost != nil {
			h.promptHost.IdentityChanged()
		}
	}
	if err != nil {
		// The identity in force is kept (or, for a write failure, the new
		// one is in force in memory); nothing else in the response depends
		// on it.
		log.Warn("prompt identity block not applied", "error", err.Error())
	}
	h.maybeFetchPromptBranding()
}

// maybeFetchPromptBranding starts independent downloads for the two assets
// after assignment. Each digest has its own retry delay.
func (h *Heartbeat) maybeFetchPromptBranding() {
	if h.isParked() || h.promptIdentity == nil {
		return
	}
	if sha, need := h.promptIdentity.NeedsLogo(); need {
		h.fetchPendingPromptAsset(&h.promptLogoState, sha, h.promptIdentity.FetchLogo, promptidentity.ErrStaleLogo)
	}
	if sha, need := h.promptIdentity.NeedsTrayIcon(); need {
		h.fetchPendingPromptAsset(&h.promptTrayIconState, sha, h.promptIdentity.FetchTrayIcon, promptidentity.ErrStaleTrayIcon)
	}
}

func (h *Heartbeat) fetchPendingPromptAsset(st *promptAssetFetchState, sha string, fetch func(context.Context, string) error, stale error) {
	st.mu.Lock()
	if st.inflight || (st.failedSha == sha && time.Since(st.failedAt) < promptAssetRetryAfter) {
		st.mu.Unlock()
		return
	}
	st.inflight = true
	st.mu.Unlock()

	startPromptAssetFetch(func() {
		ctx, cancel := context.WithTimeout(context.Background(), promptAssetFetchTimeout)
		defer cancel()
		err := fetch(ctx, sha)
		st.mu.Lock()
		st.inflight = false
		active := err == nil || errors.Is(err, promptidentity.ErrTrayIconMetadataWrite)
		if active && err != nil {
			log.Warn("verified tray icon is active; will retry persisting its metadata", "error", err.Error())
		}
		if !active && !errors.Is(err, stale) {
			st.failedSha, st.failedAt = sha, time.Now()
			if st.lastErr != err.Error() {
				st.lastErr = err.Error()
				log.Warn("keeping the last verified branding asset after download failure", "error", err.Error())
			}
		} else {
			st.failedSha, st.lastErr = "", ""
		}
		st.mu.Unlock()
		if active && h.promptHost != nil {
			h.promptHost.IdentityChanged()
		}
	})
}

// fetchPromptLogo downloads the logo bytes for sha over the authenticated
// API channel (GET /api/v1/agents/:id/prompt-identity/logo?sha256=<hex>).
// Redirects are not followed and the body is capped one byte past the
// limit, so the store sees an oversized logo and refuses it.
func (h *Heartbeat) fetchPromptLogo(ctx context.Context, sha string) ([]byte, error) {
	return h.fetchPromptAsset(ctx, "logo", sha, promptidentity.MaxLogoBytes)
}

func (h *Heartbeat) fetchPromptTrayIcon(ctx context.Context, sha string) ([]byte, error) {
	return h.fetchPromptAsset(ctx, "tray-icon", sha, promptidentity.MaxTrayIconBytes)
}

func (h *Heartbeat) fetchPromptAsset(ctx context.Context, asset, sha string, maxBytes int64) ([]byte, error) {
	if h.config == nil || h.config.AgentID == "" {
		return nil, errors.New("agent is not enrolled")
	}
	requestURL, err := h.pamTransportURL(fmt.Sprintf("/api/v1/agents/%s/prompt-identity/%s?sha256=%s",
		url.PathEscape(h.config.AgentID), asset, url.QueryEscape(sha)))
	if err != nil {
		return nil, err
	}
	client, err := h.pamTransportHTTPClient()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", h.authHeader())
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s request returned HTTP %d", asset, resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
}
