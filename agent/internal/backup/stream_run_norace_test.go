//go:build !race

package backup

// raceEnabled lets a slow test skip under -race.
const raceEnabled = false
