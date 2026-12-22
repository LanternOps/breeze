//go:build !race

package backup

// streamManyFailures is how many failed uploads TestStreamWholeRun/many puts
// in one run. See stream_run_race_test.go for the race-detector bound.
const streamManyFailures = 500
