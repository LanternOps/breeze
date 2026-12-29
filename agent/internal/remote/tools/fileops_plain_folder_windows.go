//go:build windows

package tools

import "os"

// os.Root does not open an entry that is a reparse point, as the folders and
// files of a cloud service are. So a folder and a file are opened by name, and
// the caller compares what was opened with what was looked at. An open can
// wait: for a program that holds an oplock on the entry.

func openFolderNamed(path string) (*os.Root, error) { return os.OpenRoot(path) }

func openHeld(_ *os.Root, folder string) (*os.File, error) { return os.Open(folder) }

func (p *PlainFolder) openForReading() (*os.File, error) { return os.Open(p.open) }

// administratorLink is for macOS and Linux. Every link on the way is refused.
func administratorLink(*os.Root, string, string, os.FileInfo) string { return "" }
