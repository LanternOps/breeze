package heartbeat

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/winupdate"
)

func TestApplyPatchSourceConfig_DispatchAndParse(t *testing.T) {
	tests := []struct {
		name        string
		update      map[string]any
		wantCalled  bool
		wantEnforce bool
	}{
		{
			name:        "snake_case block + camelCase field, true",
			update:      map[string]any{"patch_source_settings": map[string]any{"exclusiveWindowsUpdate": true}},
			wantCalled:  true,
			wantEnforce: true,
		},
		{
			name:        "camelCase block + snake_case field, false",
			update:      map[string]any{"patchSourceSettings": map[string]any{"exclusive_windows_update": false}},
			wantCalled:  true,
			wantEnforce: false,
		},
		{
			name:       "missing field → no-op (never calls enforcement)",
			update:     map[string]any{"patch_source_settings": map[string]any{}},
			wantCalled: false,
		},
		{
			name:       "non-boolean field → no-op",
			update:     map[string]any{"patch_source_settings": map[string]any{"exclusiveWindowsUpdate": "yes"}},
			wantCalled: false,
		},
		{
			name:       "non-object payload → no-op",
			update:     map[string]any{"patch_source_settings": "enabled"},
			wantCalled: false,
		},
		{
			name:       "block absent entirely → no-op",
			update:     map[string]any{"event_log_settings": map[string]any{}},
			wantCalled: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			orig := applyWinUpdate
			t.Cleanup(func() { applyWinUpdate = orig })
			var gotEnforce *bool
			applyWinUpdate = func(enforce bool) (winupdate.Result, error) {
				e := enforce
				gotEnforce = &e
				return winupdate.Result{Supported: true, Reason: "stub"}, nil
			}

			h := &Heartbeat{config: config.Default()}
			h.applyConfigUpdate(tt.update)

			if tt.wantCalled {
				if gotEnforce == nil {
					t.Fatalf("enforcement was not invoked; expected it with enforce=%v", tt.wantEnforce)
				}
				if *gotEnforce != tt.wantEnforce {
					t.Errorf("enforce = %v, want %v", *gotEnforce, tt.wantEnforce)
				}
			} else if gotEnforce != nil {
				t.Errorf("enforcement was invoked (enforce=%v) but the payload should have been a no-op", *gotEnforce)
			}
		})
	}
}

// recordingTermsProvider captures the license terms decision the manager fans out.
type recordingTermsProvider struct {
	recordingFeatureProvider
	got *bool
}

func (p *recordingTermsProvider) SetAutoAcceptLicenseTerms(accept bool) { p.got = &accept }

func TestApplyPatchSourceConfig_LicenseTerms(t *testing.T) {
	yes, no := true, false
	tests := []struct {
		name        string
		block       any
		wantAccept  *bool
		wantEnforce *bool
	}{
		{"alone, on", map[string]any{"autoAcceptLicenseTerms": true}, &yes, nil},
		{"alone in snake_case, off", map[string]any{"auto_accept_license_terms": false}, &no, nil},
		{"with the exclusive switch", map[string]any{"autoAcceptLicenseTerms": true, "exclusiveWindowsUpdate": false}, &yes, &no},
		{"missing: only the exclusive switch", map[string]any{"exclusiveWindowsUpdate": true}, nil, &yes},
		{"malformed: the exclusive switch still applies", map[string]any{"autoAcceptLicenseTerms": "true", "exclusiveWindowsUpdate": true}, nil, &yes},
		{"null: ignored", map[string]any{"autoAcceptLicenseTerms": nil}, nil, nil},
		{"malformed exclusive switch: the terms still apply", map[string]any{"autoAcceptLicenseTerms": true, "exclusiveWindowsUpdate": "yes"}, &yes, nil},
		{"not an object", "on", nil, nil},
	}
	same := func(a, b *bool) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			orig := applyWinUpdate
			t.Cleanup(func() { applyWinUpdate = orig })
			var gotEnforce *bool
			applyWinUpdate = func(enforce bool) (winupdate.Result, error) {
				gotEnforce = &enforce
				return winupdate.Result{Supported: true, Reason: "stub"}, nil
			}
			provider := &recordingTermsProvider{}
			h := &Heartbeat{config: config.Default(), patchMgr: patching.NewPatchManager(provider)}
			h.applyConfigUpdate(map[string]any{"patch_source_settings": tt.block})

			if !same(provider.got, tt.wantAccept) {
				t.Errorf("license terms setting reached the provider = %v, want %v", provider.got, tt.wantAccept)
			}
			if !same(gotEnforce, tt.wantEnforce) {
				t.Errorf("exclusive enforcement = %v, want %v", gotEnforce, tt.wantEnforce)
			}
		})
	}
}
