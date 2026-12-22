//go:build race

package backup

// streamManyFailures is how many failed uploads TestStreamWholeRun/many puts
// in one run. Each one sits out a retry backoff timer inside a synctest
// bubble, and under the race detector a few hundred of them in one run can
// stop the process with an internal ThreadSanitizer CHECK (#14205) rather
// than a reported race. Fifty still overflows the five-detail cap the case
// checks; the full count runs with the detector off.
const streamManyFailures = 50
