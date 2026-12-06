package main

import (
	"slices"
	"testing"
)

// TestDetectCapabilities_AdvertisesOnlyLocalAndS3 pins the providers the
// backup helper reports: a local path and S3-compatible storage are the only
// destinations it can write to.
func TestDetectCapabilities_AdvertisesOnlyLocalAndS3(t *testing.T) {
	got := detectCapabilities().Providers
	if want := []string{"local", "s3"}; !slices.Equal(got, want) {
		t.Fatalf("Providers = %v, want %v", got, want)
	}
}
