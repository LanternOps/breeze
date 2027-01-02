//go:build !windows && !linux

package hwhealth

func wellKnownDirs([]string) []string { return nil }
