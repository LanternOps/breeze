package heartbeat

import (
	"context"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

type principalConnection struct {
	delivery  sync.Mutex
	session   *sessionbroker.Session
	pinnedKey string
	lease     *principalLease
	delivered string
}

type principalLease struct {
	owner                         principalOwner
	members                       map[*principalConnection]bool
	issuance                      string
	token                         *secmem.SecureString
	expiresAt, refreshAt, retryAt time.Time
	failures                      int
	inflight                      bool
}

func (l *principalLease) forgetToken() {
	if l.token != nil {
		l.token.Zero()
	}
	l.issuance = ""
	l.token = nil
}

type mintAttempt struct {
	key string
	at  time.Time
}

const (
	principalHourlyBudget   = 48
	principalNewOwnerBudget = 24
	principalOwnerInterval  = 10 * time.Second
)

type principalTokenManager struct {
	capable   func() bool
	api       principalTokenAPI
	sessions  func() []*sessionbroker.Session
	owner     func(*sessionbroker.Session) (principalOwner, bool)
	now       func() time.Time
	async     func(func())
	stop      <-chan struct{}
	wake      chan struct{}
	startOnce sync.Once
	ctx       context.Context
	cancel    context.CancelFunc
	work      sync.WaitGroup

	mu                   sync.Mutex
	mintAllowed, stopped bool
	generation           uint64
	connections          map[*sessionbroker.Session]*principalConnection
	leases               map[string]*principalLease
	attempts             []mintAttempt
	// Retirements are registered under the same lock that forgets the token.
	// The value is true once the revoke worker has been dispatched.
	revokes map[string]bool
}

func newPrincipalTokenManager(api principalTokenAPI, sessions func() []*sessionbroker.Session, owner func(*sessionbroker.Session) (principalOwner, bool)) *principalTokenManager {
	ctx, cancel := context.WithCancel(context.Background())
	return &principalTokenManager{
		api: api, sessions: sessions, owner: owner, now: time.Now,
		async: func(f func()) { go f() }, wake: make(chan struct{}, 1),
		ctx: ctx, cancel: cancel,
		connections: make(map[*sessionbroker.Session]*principalConnection),
		leases:      make(map[string]*principalLease),
		revokes:     make(map[string]bool),
	}
}

func (m *principalTokenManager) setMintAllowed(allowed bool) {
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return
	}
	if m.mintAllowed != allowed {
		m.generation++
		m.mintAllowed = allowed
		if !allowed {
			for _, l := range m.leases {
				m.retireLocked(l)
				l.retryAt = time.Time{}
				l.failures = 0
			}
		}
	}
	m.mu.Unlock()
	m.flushRevokes()
	if allowed && m.stop != nil {
		m.startOnce.Do(func() { go m.run(m.stop) })
	}
	m.poke()
}

func (m *principalTokenManager) poke() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

func (m *principalTokenManager) sessionAuthenticated(*sessionbroker.Session) { m.poke() }

func (m *principalTokenManager) run(stop <-chan struct{}) {
	t := time.NewTicker(principalTokenTick)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-m.ctx.Done():
			return
		case <-m.wake:
		case <-t.C:
		}
		m.reconcile()
	}
}

func eligibleForPrincipalToken(s *sessionbroker.Session) bool {
	return s != nil && !s.IsClosed() && shouldPushHelperToken(s.AllowedScopes) && s.PrincipalTokenProtocolVersion >= 1
}

func (m *principalTokenManager) queueRevokeLocked(id string) {
	if id != "" {
		if _, exists := m.revokes[id]; !exists {
			m.revokes[id] = false
		}
	}
}

func (m *principalTokenManager) retireLocked(l *principalLease) {
	m.queueRevokeLocked(l.issuance)
	l.forgetToken()
}

func (m *principalTokenManager) detachLocked(c *principalConnection) {
	l := c.lease
	if l == nil {
		return
	}
	c.lease = nil
	delete(l.members, c)
	if len(l.members) == 0 {
		m.retireLocked(l)
		l.retryAt = time.Time{}
		l.failures = 0
		if !l.inflight {
			delete(m.leases, l.owner.key)
		}
	}
}

func (m *principalTokenManager) sessionClosed(s *sessionbroker.Session) {
	m.mu.Lock()
	if c := m.connections[s]; c != nil {
		m.detachLocked(c)
		delete(m.connections, s)
	}
	m.mu.Unlock()
	m.flushRevokes()
}

// Synchronize membership and clear expired frames before scheduling one
// request per owner. The worker rechecks the budget immediately before HTTP.
func (m *principalTokenManager) reconcile() {
	for _, s := range m.sessions() {
		if !eligibleForPrincipalToken(s) {
			continue
		}
		m.mu.Lock()
		c := m.connections[s]
		if c == nil && m.mintAllowed && !s.IsClosed() {
			c = &principalConnection{session: s}
			m.connections[s] = c
		}
		// No account lookup or IPC is needed between delivery and refresh.
		quiet := c != nil && c.lease != nil && c.lease.token != nil && c.delivered == c.lease.issuance && m.now().Before(c.lease.refreshAt)
		m.mu.Unlock()
		if c != nil && !quiet {
			m.syncConnection(c)
		}
	}
	m.mu.Lock()
	var due []*principalLease
	generation := m.generation
	now := m.now()
	if m.mintAllowed {
		for _, l := range m.leases {
			if len(l.members) == 0 || l.inflight || now.Before(l.retryAt) || l.token != nil && now.Before(l.refreshAt) {
				continue
			}
			if !m.mintBudgetAvailableLocked(l, now) {
				continue
			}
			l.inflight = true
			m.work.Add(1)
			due = append(due, l)
		}
	}
	m.mu.Unlock()
	for _, l := range due {
		m.async(func() {
			defer m.work.Done()
			m.mint(l, generation)
		})
	}
	m.flushRevokes()
}

// syncConnection re-attests the actual receiving connection immediately
// before copying an owner credential into its frame. It serializes writes
// for that connection, including clears, without holding the manager lock
// across directory, file or IPC operations.
func (m *principalTokenManager) syncConnection(c *principalConnection) {
	c.delivery.Lock()
	defer c.delivery.Unlock()
	s := c.session
	m.mu.Lock()
	allowed, generation := m.mintAllowed, m.generation
	m.mu.Unlock()
	var owner principalOwner
	ok := false
	if allowed && eligibleForPrincipalToken(s) {
		owner, ok = m.owner(s)
	}
	m.mu.Lock()
	if m.connections[s] != c {
		m.mu.Unlock()
		return
	}
	changed := ok && c.pinnedKey != "" && owner.key != c.pinnedKey
	valid := ok && !changed && m.generation == generation && m.mintAllowed && !s.IsClosed()
	if !valid {
		m.detachLocked(c)
	} else if c.lease == nil {
		c.pinnedKey = owner.key
		l := m.leases[owner.key]
		if l == nil {
			l = &principalLease{owner: owner, members: make(map[*principalConnection]bool)}
			m.leases[owner.key] = l
		}
		c.lease = l
		l.members[c] = true
	}
	l := c.lease
	if l != nil && l.token != nil && !m.now().Before(l.expiresAt) {
		m.retireLocked(l)
	}
	var frame ipc.HelperPrincipalToken
	target := ""
	if l != nil {
		target = l.issuance
	}
	if target == c.delivered {
		m.mu.Unlock()
		if changed {
			_ = s.Close()
		}
		return
	}
	if target != "" {
		m.mu.Unlock()
		capable := m.capable()
		receiver, attested := m.owner(s)
		m.mu.Lock()
		if m.connections[s] != c || c.lease != l || l.issuance != target || !m.mintAllowed || m.generation != generation || !eligibleForPrincipalToken(s) {
			m.mu.Unlock()
			return
		}
		now := m.now()
		remaining := l.expiresAt.Sub(now)
		changed = attested && receiver.key != c.pinnedKey
		if !capable || !attested || changed || remaining <= 0 {
			m.detachLocked(c)
			target = ""
		} else {
			// Express the monotonic time remaining on the receiver's current wall clock.
			frame = ipc.HelperPrincipalToken{
				Token: l.token.Reveal(), DisplayName: receiver.display,
				ExpiresAt: now.Add(remaining).UTC().Format(time.RFC3339Nano),
			}
		}
	}
	send := target != c.delivered
	c.delivered = target
	m.mu.Unlock()
	if send {
		if err := s.SendNotify("", ipc.TypeHelperPrincipalToken, frame); err != nil {
			log.Warn("assist credential delivery failed; closing session")
			_ = s.Close()
			m.sessionClosed(s)
		}
	}
	if changed {
		_ = s.Close()
	}
}

// A rolling hour of attempts bounds state even under connection churn.
// New issuances cannot consume the last half of the device budget.
func (m *principalTokenManager) mintBudgetAvailableLocked(l *principalLease, now time.Time) bool {
	first := 0
	for first < len(m.attempts) && !m.attempts[first].at.After(now.Add(-time.Hour)) {
		first++
	}
	m.attempts = m.attempts[first:]
	limit := principalHourlyBudget
	if l.token == nil {
		limit = principalNewOwnerBudget
	}
	if len(m.attempts) >= limit {
		return false
	}
	for _, a := range m.attempts {
		if a.key == l.owner.key && now.Sub(a.at) < principalOwnerInterval {
			return false
		}
	}
	return true
}

func (m *principalTokenManager) mint(l *principalLease, generation uint64) {
	// Pick a current, attested member. A close during the request does not
	// disqualify the owner's other connections.
	m.mu.Lock()
	members := leaseMembers(l)
	m.mu.Unlock()
	var owner principalOwner
	verified := false
	for _, c := range members {
		if !eligibleForPrincipalToken(c.session) {
			continue
		}
		if o, ok := m.owner(c.session); ok && o.key == l.owner.key {
			m.mu.Lock()
			member := c.lease == l
			m.mu.Unlock()
			if member {
				owner = o
				verified = true
				break
			}
		}
	}
	capable := verified && m.capable()
	m.mu.Lock()
	started := m.now()
	if verified && !capable && m.generation == generation {
		m.retireLocked(l)
		l.failures = 0
		l.retryAt = time.Time{}
		m.finishMintLocked(l)
		members = leaseMembers(l)
		m.mu.Unlock()
		for _, c := range members {
			m.syncConnection(c)
		}
		m.flushRevokes()
		return
	}
	if !capable || m.generation != generation || !m.mintAllowed || len(l.members) == 0 || !m.mintBudgetAvailableLocked(l, started) {
		m.finishMintLocked(l)
		m.mu.Unlock()
		return
	}
	m.attempts = append(m.attempts, mintAttempt{l.owner.key, started})
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(m.ctx, principalRequestTimeout)
	res, err := m.api.mintPrincipalToken(ctx, principalMintRequest{PrincipalKey: owner.key, PrincipalKind: owner.kind, DisplayUsername: owner.display, WinSessionID: owner.winSessionID})
	cancel()
	m.mu.Lock()
	now := m.now()
	expires := started.Add(min(res.Lifetime, principalTokenTTL))
	current := m.generation == generation && m.mintAllowed && len(l.members) > 0
	if err == nil {
		// The server rotated any earlier issuance when this request succeeded.
		l.forgetToken()
		if current && expires.After(now) {
			l.token = secmem.NewSecureString(res.Token)
			l.issuance = res.IssuanceID
			l.expiresAt = expires
			l.refreshAt = started.Add(expires.Sub(started) * principalRefreshNumerator / principalRefreshDenominator)
			l.failures = 0
			l.retryAt = time.Time{}
		} else {
			m.queueRevokeLocked(res.IssuanceID)
		}
	}
	if current && (err != nil || !expires.After(now)) {
		l.failures++
		l.retryAt = now.Add(doublingBackoff(l.failures, principalMintRetryMin, principalMintRetryMax))
		log.Warn("assist credential mint failed; will retry")
	}
	m.finishMintLocked(l)
	members = leaseMembers(l)
	m.mu.Unlock()
	for _, c := range members {
		m.syncConnection(c)
	}
	m.flushRevokes()
}

func leaseMembers(l *principalLease) []*principalConnection {
	out := make([]*principalConnection, 0, len(l.members))
	for c := range l.members {
		out = append(out, c)
	}
	return out
}

func (m *principalTokenManager) finishMintLocked(l *principalLease) {
	l.inflight = false
	if len(l.members) == 0 {
		delete(m.leases, l.owner.key)
	}
}

func (m *principalTokenManager) flushRevokes() {
	m.mu.Lock()
	var ids []string
	for id, running := range m.revokes {
		if !running {
			m.revokes[id] = true
			ids = append(ids, id)
			m.work.Add(1)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.async(func() {
			defer m.work.Done()
			m.revoke(id)
			m.mu.Lock()
			delete(m.revokes, id)
			m.mu.Unlock()
		})
	}
}

func (m *principalTokenManager) revoke(id string) {
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-m.ctx.Done():
				return
			case <-time.After(time.Duration(attempt) * 250 * time.Millisecond):
			}
		}
		ctx, cancel := context.WithTimeout(m.ctx, principalRequestTimeout)
		err := m.api.revokePrincipalToken(ctx, id)
		cancel()
		if err == nil {
			return
		}
	}
	log.Warn("assist credential revoke failed; issuance will expire")
}

func (m *principalTokenManager) shutdown(parent context.Context) {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	m.mu.Lock()
	m.stopped = true
	m.mintAllowed = false
	m.generation++
	for _, l := range m.leases {
		m.retireLocked(l)
	}
	m.mu.Unlock()
	// Launch independently even if an HTTP operation stalls. Already-running
	// mints and their late issuance revokes are included in the same drain.
	m.flushRevokes()
	done := make(chan struct{})
	go func() { m.work.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
	m.cancel()
}
