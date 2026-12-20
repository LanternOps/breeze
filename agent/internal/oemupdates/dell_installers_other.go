//go:build !windows

package oemupdates

// The Dell lane runs on Windows only; elsewhere nothing is watched.
func newSystemInstallers() installerProbe { return nil }
