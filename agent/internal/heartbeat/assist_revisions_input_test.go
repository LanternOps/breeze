package heartbeat

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
)

func TestAssistRevisions_UpsertsFirst64AndEvictsLeastRecentlyUpdatedOwner(t *testing.T) {
	h := newRevisionHarness(t)
	var keys []string
	var entries []revisionFixture
	for i := range 65 {
		key := fmt.Sprintf("win:S-1-5-%d", 1000+i)
		keys = append(keys, key)
		entries = append(entries, revisionFixture{key, fmt.Sprintf("%02x", i)})
	}
	t.Run("first 64", func(t *testing.T) {
		h := newRevisionHarness(t)
		h.beat(t, entries...)
		got := h.m.latestRevisions
		if len(got) != 64 {
			t.Fatalf("stored %d revisions, want 64", len(got))
		}
		for _, e := range entries[:64] {
			if got[e.Owner] != e.Revision {
				t.Fatal("expected each of the first 64 revisions")
			}
		}
	})
	live := h.addSession(t, "live", 1, keys[62])
	h.beat(t, entries[:64]...)
	expectCredential(t, live)
	expectRevisions(t, live, "3e")
	// Refresh the oldest entry before introducing a new owner. Within a
	// single server block the most recently active owner is listed first.
	h.beat(t, entries[63])
	h.beat(t, entries[64])
	got := h.m.latestRevisions
	if len(got) != 64 || got[keys[62]] != "" || got[keys[63]] != "3f" || got[keys[64]] != "40" {
		t.Fatal("expected the least recently updated entry to yield its place")
	}
	peer := h.addSession(t, "joining", 1, keys[62])
	h.m.reconcile()
	expectCredential(t, peer)
	expectRevisions(t, peer, "3e")
	expectRevisions(t, live)
}

func TestAssistRevisions_LiveLeaseDeliversUpdateAfterCacheEviction(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "live", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "a1"})
	expectCredential(t, s)
	expectRevisions(t, s, "a1")

	update := revisionResponse(t, revisionFixture{revisionTestOwner, "a2"})
	h.hb.processHeartbeatResponse(&update)
	var newer [64]revisionFixture
	for i := range newer {
		newer[i] = revisionFixture{fmt.Sprintf("win:S-1-5-21-%d", i+1), "bb"}
	}
	evict := revisionResponse(t, newer[:]...)
	h.hb.processHeartbeatResponse(&evict)
	if _, cached := h.m.latestRevisions[revisionTestOwner]; cached {
		t.Fatal("expected eviction before the next worker pass")
	}
	h.m.reconcile()
	expectRevisions(t, s, "a2")
	h.m.reconcile()
	expectRevisions(t, s)
}

func TestAssistRevisions_AcceptsAccountKeyCharactersAndLowercaseHex(t *testing.T) {
	h := newRevisionHarness(t)
	maxKey := "win:S-1-5-" + strings.Repeat("1", 200-len("win:S-1-5-"))
	valid := strings.Repeat("f", 64)
	keys := []string{maxKey, "mac:01234567-89AB-CDEF-ABCD-0123456789EF", "lin:1000:01234567-89ab-4def-abcd-0123456789ef"}
	badKeys := []string{maxKey + "1", "win:S_1", "mac:Z", "lin:1000/abc", "win:S 1", "lin:1000:\u200b", "mac:\u202e", "mac:é", "mac:g", "win:s"}
	var entries []revisionFixture
	for _, k := range keys {
		entries = append(entries, revisionFixture{k, valid})
	}
	for _, k := range badKeys {
		entries = append(entries, revisionFixture{k, "bad"})
	}
	for _, rev := range []string{"", valid + "f", "ABCD", "f0g", "a b", "a\n", "a\u200b", "a\u202e"} {
		entries = append(entries, revisionFixture{maxKey, rev})
	}
	h.beat(t, entries...)
	got := h.m.latestRevisions
	if len(got) != len(keys) {
		t.Fatalf("stored revisions for %d owners, want %d", len(got), len(keys))
	}
	for _, k := range keys {
		if got[k] != valid {
			t.Fatal("expected the valid digest and account key to be preserved")
		}
	}
}

func TestAssistRevisions_JSONShapesAndDuplicateKeys(t *testing.T) {
	for _, tc := range []struct{ name, raw, want string }{
		{"absent", "", "aa"}, {"null", " null ", "aa"}, {"empty array", "[]", "aa"}, {"object", "{}", "aa"}, {"string", `"x"`, "aa"},
		{"truncated", `[{"ownerKey":"win:S-1-5-1001","revision":"bb"},`, "aa"},
		{"truncated at bound", "[" + strings.Repeat(`{"ownerKey":"win:S-1-5-1001","revision":"bb"},`, 64), "aa"},
		{"entry shapes", `[false,1,null,[],{},{"ownerKey":42,"revision":"ee"},{"ownerKey":"win:S-1-5-1001","revision":true}]`, "aa"},
		{"valid sibling", `[42,{"ownerKey":"win:S-1-5-1001","revision":"bb"},{}]`, "bb"},
		{"duplicate owner and field", `[{"ownerKey":"win:S-1-5-1001","revision":"bb"},{"ownerKey":"win:S-1-5-1001","revision":"cc","revision":"dd"}]`, "dd"},
		{"final field is a string", `[{"ownerKey":"win:S-1-5-1001","revision":false,"revision":"bb"}]`, "bb"},
		{"final field is null", `[{"ownerKey":"win:S-1-5-1001","revision":"bb","revision":null}]`, "aa"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newRevisionHarness(t)
			s := h.addSession(t, "live", 1, revisionTestOwner)
			h.beat(t, revisionFixture{revisionTestOwner, "aa"})
			expectCredential(t, s)
			expectRevisions(t, s, "aa")
			h.m.applyAssistRevisions(json.RawMessage(tc.raw))
			h.m.reconcile()
			if tc.want == "aa" {
				expectRevisions(t, s)
			} else {
				expectRevisions(t, s, tc.want)
			}
			if got := h.m.connections[s.session].lease.revision; got != tc.want {
				t.Fatalf("lease revision = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAssistRevisions_InvalidInputWarnsOncePerTenMinutes(t *testing.T) {
	var logs syncBuf
	logging.Init("text", "info", &logs)
	t.Cleanup(func() { logging.Init("text", "info", nil) })
	h := newRevisionHarness(t)
	h.m.setMintAllowed(true)
	warnings := func(want int) {
		t.Helper()
		if got := strings.Count(logs.String(), "level=WARN"); got != want {
			t.Fatalf("warnings = %d, want %d", got, want)
		}
	}
	h.m.applyAssistRevisions(nil)
	h.m.applyAssistRevisions(json.RawMessage(" null "))
	warnings(0)
	h.m.applyAssistRevisions(json.RawMessage(`"sensitive-block"`))
	warnings(1)
	h.clock = h.clock.Add(10*time.Minute - time.Second)
	h.m.applyAssistRevisions(json.RawMessage(`[{"ownerKey":"sensitive-owner","revision":"sensitive-value"}]`))
	warnings(1)
	h.clock = h.clock.Add(time.Second)
	h.m.applyAssistRevisions(json.RawMessage(`[{"ownerKey":"sensitive-owner","revision":"sensitive-value"}]`))
	warnings(2)
	if strings.Contains(logs.String(), "sensitive") {
		t.Fatal("expected value-free warnings")
	}
}
