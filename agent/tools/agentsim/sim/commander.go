package sim

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// Commander queues commands for simulated devices through the admin API, so
// the agents' command-result path carries load. Its requests are not agent
// traffic and are never recorded in the route mix.
type Commander struct {
	ServerURL string
	Cfg       CommanderConfig
	Client    *http.Client
	Rec       *Recorder
	DeviceIDs func() []string

	authMu sync.Mutex
	token  string
	// since is the server's clock at the first login, started ours.
	since, started time.Time

	unknownMu sync.Mutex
	unknownBy map[string]uint64 // deviceId -> dispatches whose outcome is unknown
	found     map[string]uint64 // of those, the ones the join has since found; used by the join only
}

func (c *Commander) currentToken() string {
	c.authMu.Lock()
	defer c.authMu.Unlock()
	return c.token
}

// relogin replaces the token unless someone already replaced stale: the API
// allows only a few logins per window.
func (c *Commander) relogin(ctx context.Context, stale string) (string, error) {
	c.authMu.Lock()
	defer c.authMu.Unlock()
	if c.token != stale {
		return c.token, nil
	}
	token, date, err := c.login(ctx)
	if err != nil {
		return "", err
	}
	c.token = token
	if c.since.IsZero() {
		c.since, c.started = date, time.Now()
	}
	return token, nil
}

func (c *Commander) unknown() (map[string]uint64, time.Time, time.Time) {
	c.unknownMu.Lock()
	defer c.unknownMu.Unlock()
	out := maps.Clone(c.unknownBy)
	c.authMu.Lock()
	defer c.authMu.Unlock()
	return out, c.since, c.started
}

func (c *Commander) Run(ctx context.Context) error {
	token, err := c.relogin(ctx, "")
	if err != nil {
		return err
	}
	lim := rate.NewLimiter(rate.Limit(c.Cfg.PerMinute/60), 1)
	next := 0
	for {
		if err := lim.Wait(ctx); err != nil {
			return nil // run over
		}
		ids := c.DeviceIDs()
		if len(ids) == 0 {
			continue
		}
		deviceID := ids[next%len(ids)]
		next++
		status, commandID, err := c.dispatch(ctx, token, deviceID)
		if err == nil && status == http.StatusUnauthorized { // access token expired
			if token, err = c.relogin(ctx, token); err != nil {
				return err
			}
			status, commandID, err = c.dispatch(ctx, token, deviceID)
		}
		ok := err == nil && status == http.StatusCreated
		switch {
		case ok && commandID != "":
			c.Rec.Ledger().Dispatched(commandID, deviceID)
		case err != nil || status >= http.StatusInternalServerError || status < http.StatusMultipleChoices:
			// The row may exist: find it after the run.
			c.unknownMu.Lock()
			if c.unknownBy == nil {
				c.unknownBy = map[string]uint64{}
			}
			c.unknownBy[deviceID]++
			c.unknownMu.Unlock()
		}
		c.Rec.CommandDispatched(ok)
	}
}

// login signs in as the lab admin. A login with no auth-binding cookie is
// answered 428 auth_binding_rotation_required with a Set-Cookie; the client
// (which must carry a cookie jar) retries once and the second attempt succeeds.
func (c *Commander) login(ctx context.Context) (string, time.Time, error) {
	var date time.Time
	body, _ := json.Marshal(map[string]string{"email": c.Cfg.Email, "password": c.Cfg.Password})
	var (
		status int
		data   []byte
	)
	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.ServerURL+"/api/v1/auth/login", bytes.NewReader(body))
		if err != nil {
			return "", date, err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := c.Client.Do(req)
		if err != nil {
			return "", date, fmt.Errorf("commander login: %w", err)
		}
		data, _ = io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		status = resp.StatusCode
		date, _ = http.ParseTime(resp.Header.Get("Date")) // zero: unknown dispatches stay unknown
		if status != http.StatusPreconditionRequired {
			break
		}
	}
	var out struct {
		Tokens *struct {
			AccessToken string `json:"accessToken"`
		} `json:"tokens"`
	}
	if status != http.StatusOK || json.Unmarshal(data, &out) != nil || out.Tokens == nil || out.Tokens.AccessToken == "" {
		return "", date, fmt.Errorf("commander login: HTTP %d with no access token (the lab stack pins MFA_FORCE_FOR_PARTNER_ADMIN=false; check --admin-email/--admin-password)", status)
	}
	return out.Tokens.AccessToken, date, nil
}

func (c *Commander) dispatch(ctx context.Context, token, deviceID string) (int, string, error) {
	body, _ := json.Marshal(map[string]string{"type": c.Cfg.CommandType})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.ServerURL+"/api/v1/devices/"+deviceID+"/commands", bytes.NewReader(body))
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.Client.Do(req)
	if err != nil {
		return 0, "", err
	}
	var out struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out) // no id: joined only if delivered
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode, out.ID, nil
}
