//go:build !race

package backup

// raceEnabled lets TestStreamWholeRun skip its "many" case under -race.
const raceEnabled = false
