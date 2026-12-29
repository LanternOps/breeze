package bmr

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"testing"
)

// A link that the recovery cannot put on the way changes nothing, so a link
// that it follows already is not followed again, without end.
func TestRecoveryLinks_ALoopBehindAFolderThatStays(t *testing.T) {
	defer debug.SetMaxStack(debug.SetMaxStack(3 << 20)) // An endless recursion ends soon.
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		ownersOnMachine(t)
		symlinkOrSkip(t, at("c/a"), at("c/a"))
		entries := order([]ownedEntry{
			{path: at("c"), link: "a/b/c", way: users()},
			{path: at("b/a"), link: at("c/a"), uid: -1, way: users()},
			{path: at("b/a/a/a"), content: "x", uid: -1},
			{path: root, mode: 0o755},
		})
		for run := 1; run <= 2; run++ {
			res := recoverOwned(t, attested, entries...)
			said := strings.Join(res.Warnings, "\n")
			// The folder c stays. The link b/a leads nowhere, so it gives way.
			if res.Status != "partial" || res.FilesRestored != 2 || res.FailedFiles != 1 || len(res.Warnings) != 3 ||
				!strings.Contains(said, "recreate failed for "+at("c")+":") || !strings.Contains(said, at("b/a")+" (led to "+at("c/a")+")") {
				t.Fatalf("run %d: %+v", run, res)
			}
			wantFile(t, at("b/a/a/a"), "x")
			wantLinkTo(t, at("c/a"), at("c/a"))
			if left, err := os.ReadDir(at("c")); err != nil || len(left) != 1 {
				t.Fatalf("run %d: %v %v", run, left, err)
			}
		}
	})
}

// countLinksFollowed counts how often the recovery asks for an owner. It does so
// whenever it follows a link that the backup has no record of.
func countLinksFollowed(t *testing.T) *int {
	ownersOnMachine(t)
	n, orig := 0, ownerOf
	ownerOf = func(path string) string { n++; return orig(path) }
	return &n
}

// Every link of a chain is followed for the ones before it. That must not
// double the work at each of them if a link cannot be put at the end.
func TestRecoveryLinks_AChainToAFolderThatStays(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	followed := countLinksFollowed(t)
	check(t, os.MkdirAll(at("c/data"), 0o755))
	const links = 14
	for i := range links {
		to := at(fmt.Sprint("m", i+1))
		if i == links-1 {
			to = at("c/data")
		}
		folderLinkOrSkip(t, to, at(fmt.Sprint("m", i)))
	}
	res := recoverOwned(t, false,
		ownedEntry{path: root, mode: 0o755},
		ownedEntry{path: at("c"), link: at("other"), way: users()},
		ownedEntry{path: at("m0"), link: at("m1"), way: users()},
		ownedEntry{path: at("m0/f"), content: "x", uid: -1},
	)
	if res.Status != "partial" || res.FailedFiles != 1 || *followed > 100*links {
		t.Fatalf("%d links followed, %+v", *followed, res)
	}
	wantFile(t, at("c/data/f"), "x")
}

// Two recorded links belong at one place, and two others at a second one, each
// as long as a certain one stands at the other place. So each that is put makes
// room for the next. k0 leads through both places to itself.
func TestRecoveryLinks_LinksThatTakeEachOthersPlace(t *testing.T) {
	defer debug.SetMaxStack(debug.SetMaxStack(3 << 20))
	root, err := filepath.EvalSymlinks(t.TempDir())
	check(t, err)
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	followed := countLinksFollowed(t)
	for _, name := range []string{"p", "q", "away", "p1", "p2", "q1", "q2"} {
		check(t, os.Mkdir(at(name), 0o755))
	}
	// to1 leads to p if q/a leads to q2, to2 if it leads to q1, and to3 leads to
	// q if p/a leads to p1, to4 if it leads to p2.
	for name, target := range map[string]string{
		"to1": "q/a/1", "q2/1": "p", "q1/1": "away", "to2": "q/a/2", "q1/2": "p", "q2/2": "away",
		"to3": "p/a/3", "p1/3": "q", "p2/3": "away", "to4": "p/a/4", "p2/4": "q", "p1/4": "away",
		"p/a": "p1", "q/a": "q1",
		"k0": "p/a/n", "p1/n": "q/a/n", "p2/n": "q/a/n", "q1/n": "k0", "q2/n": "k0",
	} {
		folderLinkOrSkip(t, at(target), at(name))
	}
	r, err := planLinks(&snapshotManifest{Files: []manifestFile{
		systemLink(at("to1/a"), at("p1")), systemLink(at("to2/a"), at("p2")),
		systemLink(at("to3/a"), at("q1")), systemLink(at("to4/a"), at("q2")),
	}}, nil, nil)
	check(t, err)
	r.knowPlaces()
	for _, folder := range r.places.folders {
		for _, l := range folder.links {
			l.early = maxLinkHops - 2 // Two times are enough here.
		}
	}
	r.follows(at("k0"), r.putLinkAt)
	if *followed > 100 {
		t.Fatalf("%d links followed", *followed)
	}
	for _, folder := range r.places.folders {
		for _, l := range folder.links {
			if l.early != maxLinkHops {
				t.Errorf("%s was put %d times", l.dest, l.early-maxLinkHops+2)
			}
		}
	}
}

// A link is put before its turn only so often. After that, the one that stands
// at its place stays, and content passes it only if the rule allows it.
func TestRecoveryLinks_ALinkThatWasPutTooOften(t *testing.T) {
	for _, owner := range []string{systemOwner, fmt.Sprint(testUser)} {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		m := ownersOnMachine(t)
		for _, name := range []string{"old", "new"} {
			check(t, os.Mkdir(at(name), 0o755))
		}
		m.link(t, at("old"), at("a"), owner)
		r, err := planLinks(&snapshotManifest{Files: []manifestFile{systemLink(at("a"), at("new"))}}, nil, nil)
		check(t, err)
		place := r.realPath(at("a"))
		r.missingAt(place).early = maxLinkHops
		if err := r.putLinkAt(place); errors.Is(err, errUsersLink) != (owner != systemOwner) || err != nil && !errors.Is(err, errUsersLink) {
			t.Fatalf("owner %q: %v", owner, err)
		}
		wantLinkTo(t, at("a"), at("old"))
		r.missingAt(place).early--
		check(t, r.putLinkAt(place))
		wantLinkTo(t, at("a"), at("new"))
	}
}

// systemLink is the entry of a link that nobody but the system could exchange.
func systemLink(name, target string) manifestFile {
	return manifestFile{SourcePath: name, Kind: "symlink", LinkTarget: target, Owner: &manifestFileOwner{}, PathUsers: &manifestPathUsers{UIDs: []int{}}}
}

// What the recovery knows about links that stand holds as long as nothing
// changes on the disk, also when a link cannot be put.
func TestRecoveryLinks_WhatIsKnownWhenALinkCannotBePut(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	ownersOnMachine(t)
	check(t, os.MkdirAll(at("full/data"), 0o755))
	folderLinkOrSkip(t, at("full"), at("other"))
	folderLinkOrSkip(t, at("full"), at("a"))
	r, err := planLinks(&snapshotManifest{Files: []manifestFile{systemLink(at("full"), at("new")), systemLink(at("a"), at("new"))}}, nil, nil)
	check(t, err)
	other := r.realPath(at("other"))
	knows := func() bool { _, known := r.followed[r.key(longNames(other))]; return known }
	if !r.follows(other, r.passes) || !knows() {
		t.Fatal("the link was not followed")
	}
	if err := r.create(&recordedLink{dest: at("full"), target: at("new")}); err == nil || !knows() {
		t.Fatalf("a folder with content stays: %v, known: %v", err, knows())
	}
	orig := symlinkFile
	t.Cleanup(func() { symlinkFile = orig })
	symlinkFile = func(string, string) error { return errors.New("disk full") }
	if err := r.create(&recordedLink{dest: at("a"), target: at("new")}); err == nil || knows() {
		t.Fatalf("the old link is gone: %v, known: %v", err, knows())
	}
}

// A chain that no system follows to its end must not use up the stack. Nobody
// knows what comes after the limit, so content may not pass.
func TestRecoveryLinks_AnEndlessChain(t *testing.T) {
	defer debug.SetMaxStack(debug.SetMaxStack(3 << 20))
	root := t.TempDir()
	at := func(i int) string { return filepath.Join(root, fmt.Sprint("m", i)) }
	ownersOnMachine(t)
	for i := range 2*maxNested + maxNested/2 {
		symlinkOrSkip(t, at(i+1), at(i))
	}
	res := recoverOwned(t, false,
		ownedEntry{path: root, mode: 0o755},
		ownedEntry{path: at(0), link: at(1), way: users()},
		ownedEntry{path: filepath.Join(at(0), "f"), content: "x", uid: -1},
	)
	if said := strings.Join(res.Warnings, "\n"); res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(said, "the link "+at(0)+" leads to "+at(1)) {
		t.Fatalf("%+v", res)
	}
	wantLinkTo(t, at(0), at(1))
}

// At the limit, no link carries: not one that stands, and not one to come.
func TestRecoveryLinks_TheLimitOfNestedLinks(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir()) // No other link on the way.
	check(t, err)
	at := func(p string) string { return filepath.Join(root, p) }
	ownersOnMachine(t)
	check(t, os.Mkdir(at("d"), 0o755))
	folderLinkOrSkip(t, at("d"), at("stands"))
	user := systemLink(at("comes"), at("d"))
	user.Owner.UID = testUser
	ownerOf = func(string) string { return fmt.Sprint(testUser) }
	for nested, want := range map[int]bool{maxNested - 1: true, maxNested: false} {
		r, err := planLinks(&snapshotManifest{Files: []manifestFile{user}}, nil, nil)
		check(t, err)
		r.nested = nested
		if got := r.follows(r.realPath(at("stands")), r.passes); got != want {
			t.Errorf("nested %d: a link that stands: %v", nested, got)
		}
		if got := r.mayCarry(r.missingAt(r.realPath(at("comes")))); got != want {
			t.Errorf("nested %d: a link to come: %v", nested, got)
		}
		if r.nested != nested {
			t.Errorf("nested %d became %d", nested, r.nested)
		}
	}
}

// A user's link leads home when the recovery first follows it. But a link that
// comes back on the way brings another one to a place that was passed already,
// and from then on the user's link leads to a folder of the system.
func TestRecoveryLinks_ALinkThatLeadsElsewhereOnceItWasFollowed(t *testing.T) {
	prepare := func(t *testing.T) func(string) string {
		root := t.TempDir()
		at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
		m := ownersOnMachine(t)
		for _, name := range []string{"p", "old", "disk", "new/x"} {
			check(t, os.MkdirAll(at(name), 0o755))
		}
		user := fmt.Sprint(testUser)
		m.folder(t, at("new/home"), user)
		m.link(t, at("old"), at("p/a"), systemOwner)
		m.link(t, at("volume/y"), at("old/x"), systemOwner)
		m.link(t, at("p/a/home"), at("disk/y"), systemOwner)
		m.link(t, at("p"), at("disk/way"), systemOwner)
		m.link(t, at("volume/way"), at("later"), systemOwner)
		m.link(t, at("p/a/x"), at("his"), user)
		return at
	}
	inBothOrders(t, func(t *testing.T, attested bool, order func([]ownedEntry) []ownedEntry) {
		at := prepare(t)
		res := recoverOwned(t, attested, order([]ownedEntry{
			{path: at("his"), link: at("p/a/x"), uid: testUser, way: users()},
			{path: at("his/f"), content: "x", uid: -1},
			{path: at("volume"), link: at("disk"), way: users()},
			{path: at("volume/f"), content: "y", uid: -1},
			{path: at("later/a"), link: at("new"), way: users()}, // This is p/a.
			{path: at("."), mode: 0o755},
		})...)
		wantNothingIn(t, at("new/x"), at("new/home"))
		wantLinkTo(t, at("his"), at("p/a/x"))
		wantLinkTo(t, at("p/a"), at("new"))
		wantFile(t, at("disk/f"), "y")
		if said := strings.Join(res.Warnings, "\n"); res.Status != "partial" || res.FailedFiles != 1 || !strings.Contains(said, "the link "+at("his")+" leads to ") {
			t.Fatalf("%+v", res)
		}
	})
	t.Run("the first answer is not kept", func(t *testing.T) {
		at := prepare(t)
		link := func(name, target string, uid int) manifestFile {
			return manifestFile{SourcePath: at(name), Kind: "symlink", LinkTarget: at(target), Owner: &manifestFileOwner{UID: uid}, PathUsers: &manifestPathUsers{UIDs: []int{}}}
		}
		r, err := planLinks(&snapshotManifest{Files: []manifestFile{link("his", "p/a/x", testUser), link("volume", "disk", 0), link("later/a", "new", 0)}}, nil, nil)
		check(t, err)
		if place := r.realPath(at("his")); !r.follows(place, r.putLinkAt) || r.follows(place, r.passes) {
			t.Fatal("want first yes, then no")
		}
	})
}
