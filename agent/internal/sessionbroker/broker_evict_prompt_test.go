package sessionbroker

import (
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

func promptScopedSession(t *testing.T, id, identity string, role ipc.HelperRole) *Session {
	t.Helper()
	s, client := newPairedSession(t, id, identity)
	t.Cleanup(func() { _ = client.Close() })
	s.HelperRole = role
	s.WinSessionID = "7"
	s.AllowedScopes = append(s.AllowedScopes, ipc.ScopePrompt)
	return s
}

func (o *observingSink) goneIDs() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string(nil), o.disconnected...)
}

// An idle-quota victim evicted while a new session registers must be reported
// to the prompt host exactly once, even when its own teardown races the eviction.
func TestRegisterNonLifecycleIdleQuotaVictimReportedGoneOnce(t *testing.T) {
	b := New("test", nil)
	b.goos = "windows"
	obs := &observingSink{}
	b.SetPromptSink(obs)
	identity := "S-1-5-18"

	var sessions []*Session
	for i := 0; i < MaxConnectionsPerIdentity; i++ {
		s := promptScopedSession(t, fmt.Sprintf("assist-%d", i), identity, ipc.HelperRoleAssist)
		s.LastSeen = time.Now()
		sessions = append(sessions, s)
		b.mu.Lock()
		b.sessions[s.SessionID] = s
		b.byIdentity[identity] = append(b.byIdentity[identity], s)
		b.mu.Unlock()
	}
	victim := sessions[0]
	victim.LastSeen = time.Now().Add(-(EvictIdleThreshold + time.Minute))

	newcomer := promptScopedSession(t, "assist-new", identity, ipc.HelperRoleAssist)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { // the evicted renderer's own teardown racing the eviction
		defer wg.Done()
		for deadline := time.Now().Add(5 * time.Second); !victim.IsClosed() && time.Now().Before(deadline); {
			time.Sleep(time.Millisecond)
		}
		_ = b.closeSession(victim)
	}()
	if err := b.registerNonLifecycleSession(identity, ipc.HelperRoleAssist, newcomer, nil); err != nil {
		t.Fatalf("register: %v", err)
	}
	wg.Wait()

	if got, want := obs.goneIDs(), []string{victim.SessionID}; !reflect.DeepEqual(got, want) {
		t.Fatalf("renderer-gone notices = %v, want %v", got, want)
	}
}

// A stale logical owner displaced at commit must be reported gone exactly once.
func TestCommitWindowsHelperStaleOwnerReportedGoneOnce(t *testing.T) {
	b := New("test", nil)
	b.goos = "windows"
	obs := &observingSink{}
	b.SetPromptSink(obs)
	key := HelperKey{WindowsSessionID: 7, Role: ipc.HelperRoleAssist}
	identity := admissionIdentityKey("S-1-5-18", 7, "windows")
	b.UpdateDesiredHelperKeys(map[HelperKey]struct{}{key: {}})

	stale := promptScopedSession(t, "assist-stale", identity, ipc.HelperRoleAssist)
	b.mu.Lock()
	b.sessions[stale.SessionID] = stale
	b.byIdentity[identity] = []*Session{stale}
	b.helperByKey[key] = stale
	b.helperByAuthKey[AuthenticatedHelperKey{PeerSID: "S-1-5-18", HelperKey: key}] = stale
	b.mu.Unlock()
	_ = stale.Close() // closed without the broker's removal: now replaceable

	reservation, err := b.reserveWindowsHelper(identity, "S-1-5-18", key)
	if err != nil {
		t.Fatalf("reserveWindowsHelper: %v", err)
	}
	if reservation.victim != stale || reservation.victimKind != helperReservationStaleOwner {
		t.Fatalf("victim = %v kind %v, want stale owner", reservation.victim, reservation.victimKind)
	}
	replacement := promptScopedSession(t, "assist-replacement", identity, ipc.HelperRoleAssist)
	if err := b.commitWindowsHelper(reservation, replacement); err != nil {
		t.Fatalf("commitWindowsHelper: %v", err)
	}
	_ = b.closeSession(stale) // late teardown of the displaced renderer: removed == false

	if got, want := obs.goneIDs(), []string{stale.SessionID}; !reflect.DeepEqual(got, want) {
		t.Fatalf("renderer-gone notices = %v, want %v", got, want)
	}
}
