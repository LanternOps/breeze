package backup

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
)

// The snapshot creators own Abandon on a stop. For a direct join the test
// owns it instead, including releasing the original journal before replay.
func resumeJournal(t *testing.T) *snapshotJournal {
	t.Helper()
	j, _, err := openSnapshotJournal(t.TempDir(), "dest", journalMaxAge)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func resumeWalk(t *testing.T, j *snapshotJournal, files []backupFile) (*fileSpool, streamPass, *walkSink) {
	t.Helper()
	j.Abandon()
	w, err := openWalkSpool(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeDecisionTest(t, w) })
	const budget = 4096
	replay, resumed, err := openSpoolingJournal(testJournalPath(t, j.path), j.header.Identity, journalMaxAge, w, budget)
	if err != nil || !resumed {
		t.Fatalf("resume=%v err=%v", resumed, err)
	}
	walk := newWalkSink(w.Dir, budget)
	t.Cleanup(func() { closeDecisionTest(t, walk.sorted) })
	for _, f := range files {
		f.snapshotPath = "path_0/" + f.sourcePath
		if err := walk.add(f); err != nil {
			t.Fatal(err)
		}
	}
	return w, streamPass{dir: w.Dir, id: j.snapshotID, journal: replay, budget: budget}, walk
}

func TestOrdinaryResumeReadsSource(t *testing.T) {
	j := digestJournal(t)
	files := digestResumeFiles(t, j)
	p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, match: true}
	v := newResumeVerifier(j, p, j.snapshotID)
	reads := 0
	v.openSource = func(string) (io.ReadCloser, error) { reads++; return io.NopCloser(strings.NewReader("abc")), nil }
	for _, f := range files {
		reuse, checked, err := v.reusable(t.Context(), f, j.entries[f.sourcePath])
		if err != nil || !reuse || !checked {
			t.Fatalf("reuse=%v checked=%v err=%v", reuse, checked, err)
		}
	}
	if reads != 2 || p.heads != 2 {
		t.Fatalf("reads=%d heads=%d", reads, p.heads)
	}
}

func TestSeedResumeFailedWindow(t *testing.T) {
	for _, mode := range []string{"checker", "502", "miss"} {
		t.Run(mode, func(t *testing.T) {
			j := resumeJournal(t)
			_, pass, walk := resumeWalk(t, j, digestResumeFiles(t, j))
			defer pass.journal.Abandon()
			p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true}
			pass.provider = failedDigestChecker{p}
			want := 0
			switch mode {
			case "502":
				pass.provider = digestResumeWriter(t, j.snapshotID, &http.Client{Transport: headTransport(func(r *http.Request) (*http.Response, error) {
					if !strings.HasSuffix(r.URL.Path, "objects:head") {
						t.Errorf("unexpected request %s", r.URL.Path)
					}
					return &http.Response{StatusCode: 502, Body: io.NopCloser(strings.NewReader(`{"code":"storage_error"}`))}, nil
				})})
			case "miss":
				pass.provider = p
				want = 2
			}
			verified := 0
			pass.markVerified = func(int64) { verified++ }
			s, err := pass.join(t.Context(), walk, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer closeDecisionTest(t, s)
			if verified != want || s.resumedCount != 0 || mode != "502" && p.heads != 1 {
				t.Fatalf("verified=%d want=%d resumed=%d heads=%d", verified, want, s.resumedCount, p.heads)
			}
		})
	}
}

func TestSeedResumeStop(t *testing.T) {
	for _, mode := range []string{"stream", "legacy"} {
		t.Run(mode, func(t *testing.T) {
			j := resumeJournal(t)
			files := digestResumeFiles(t, j)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			p := &joinWindowProvider{replayDownloads: &replayDownloads{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), seed: true, t: t, match: true}}, beforeFirstRead: cancel}
			var logs bytes.Buffer
			old := log
			defer func() { log = old }()
			log = slog.New(slog.NewJSONHandler(&logs, nil))
			var err error
			if mode == "stream" {
				w, pass, walk := resumeWalk(t, j, files)
				pass.provider = p
				_, err = createStreamingSnapshot(ctx, w, pass, walk, nil, nil, nil, &streamResult{})
			} else {
				_, err = createSnapshotWithProgress(ctx, p, files, nil, j, nil, nil)
			}
			if !errors.Is(err, errBackupStopped) || len(p.heads) != 2 || strings.Contains(logs.String(), `"level":"ERROR"`) || !strings.Contains(logs.String(), `"level":"INFO","msg":"backup stopped during seed resume`) {
				t.Fatalf("err=%v heads=%v logs=%s", err, p.heads, logs.String())
			}
		})
	}
}
