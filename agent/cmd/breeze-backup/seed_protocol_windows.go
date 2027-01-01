//go:build windows

package main

// The server starts a seed only where BACKUP_PROGRESSIVE_SEEDING allows it, and
// a later backup in parts only where BACKUP_PROGRESSIVE_SEEDING_LATER does too.
const backupSeedProtocolVersion = 1
