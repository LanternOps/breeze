package aptenv

import (
	"slices"
	"strings"
	"testing"
)

func envValue(env []string, key string) (string, bool) {
	value, found := "", false
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k == key {
			value, found = v, true // last one wins, as in os/exec
		}
	}
	return value, found
}

func TestNoninteractiveEnvAppendsWithoutDroppingBase(t *testing.T) {
	base := []string{"PATH=/usr/bin", "LANG=C.UTF-8", "DEBIAN_FRONTEND=dialog"}
	env := NoninteractiveEnv(base)

	if !slices.Contains(env, "PATH=/usr/bin") || !slices.Contains(env, "LANG=C.UTF-8") {
		t.Fatalf("base environment dropped: %v", env)
	}
	want := map[string]string{
		"DEBIAN_FRONTEND":          "noninteractive",
		"UCF_FORCE_CONFFOLD":       "1",
		"NEEDRESTART_MODE":         "l",
		"APT_LISTCHANGES_FRONTEND": "none",
		"APT_LISTBUGS_FRONTEND":    "none",
	}
	for key, value := range want {
		if got, ok := envValue(env, key); !ok || got != value {
			t.Errorf("%s = %q (present=%v), want %q", key, got, ok, value)
		}
	}
	if base[2] != "DEBIAN_FRONTEND=dialog" {
		t.Fatalf("base slice mutated: %v", base)
	}
}

func TestConffileOptionsKeepAdminVersion(t *testing.T) {
	got := ConffileOptions()
	want := []string{"-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}
	if !slices.Equal(got, want) {
		t.Fatalf("ConffileOptions() = %v, want %v", got, want)
	}
	got[0] = "mutated"
	if ConffileOptions()[0] != "-o" {
		t.Fatal("ConffileOptions returned a shared slice")
	}
}

func TestDpkgConffileFlags(t *testing.T) {
	want := []string{"--force-confdef", "--force-confold"}
	if got := DpkgConffileFlags(); !slices.Equal(got, want) {
		t.Fatalf("DpkgConffileFlags() = %v, want %v", got, want)
	}
}

func TestLockTimeoutOption(t *testing.T) {
	want := []string{"-o", "DPkg::Lock::Timeout=120"}
	if got := LockTimeoutOption(120); !slices.Equal(got, want) {
		t.Fatalf("LockTimeoutOption(120) = %v, want %v", got, want)
	}
}

func TestNoWeakeningOptions(t *testing.T) {
	all := strings.Join(append(append(ConffileOptions(), DpkgConffileFlags()...), LockTimeoutOption(1)...), " ")
	for _, banned := range []string{"allow-unauthenticated", "force-yes", "allow-downgrades", "AllowUnauthenticated", "force-all"} {
		if strings.Contains(all, banned) {
			t.Fatalf("option set contains %q: %s", banned, all)
		}
	}
}
