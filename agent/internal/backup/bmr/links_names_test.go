package bmr

import (
	"hash/maphash"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// A volume can take two spellings for one name. A restored file stays in every
// spelling, and the link that belongs there is left out and named.
func TestRecoveryLinks_ARestoredFileStaysInEverySpelling(t *testing.T) {
	for name, names := range map[string][2]string{
		"case":             {"Config", "cONFIG"},
		"final sigma":      {"\u03bf\u03b4\u03bf\u03a3", "\u03bf\u03b4\u03bf\u03c2"},
		"both sigmas":      {"\u03bf\u03b4\u03bf\u03c3", "\u03bf\u03b4\u03bf\u03c2"},
		"composed":         {"caf\u00e9", "cafe\u0301"},
		"composed, case":   {"CAF\u00c9", "cafe\u0301"},
		"sharp s":          {"stra\u00dfe", "STRASSE"},
		"capital sharp s":  {"STRA\u1e9eE", "stra\u00dfe"},
		"dotted I":         {"\u0130x", "i\u0307x"},
		"dotted I alone":   {"\u0130x", "ix"},
		"dotless i":        {"\u0131x", "Ix"},
		"ligature":         {"\ufb01le", "file"},
		"Kelvin sign":      {"\u212a1", "k1"},
		"micro sign":       {"\u00b5", "\u039c"},
		"Cherokee letters": {"\u13a0\u13f0", "\uab70\u13f8"},
	} {
		for _, reversed := range []bool{false, true} {
			if reversed {
				name += ", exchanged"
				names[0], names[1] = names[1], names[0]
			}
			t.Run(name, func(t *testing.T) {
				symlinkOrSkip(t, "x", filepath.Join(t.TempDir(), "probe"))
				probe := t.TempDir()
				check(t, os.WriteFile(filepath.Join(probe, names[0]), nil, 0o600))
				same := fileExists(filepath.Join(probe, names[1]))
				t.Logf("one name on this volume: %v", same)
				for place, paths := range map[string][2]string{
					"the file":        names,
					"its folder":      {names[0] + "/f", names[1] + "/f"},
					"a carrying link": names,
				} {
					root := t.TempDir()
					at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
					check(t, os.MkdirAll(at("srv/42"), 0o755))
					folderLinkOrSkip(t, at("srv/42"), at("cur"))
					entries := []linkFile{
						{path: at("cur/" + paths[0]), content: "restored"},
						{path: at("srv/42/" + paths[1]), link: at("elsewhere")},
					}
					status := "completed"
					if place == "a carrying link" {
						entries = append(entries, linkFile{path: at("srv/42/" + paths[1] + "/x"), content: "x"})
						if same {
							status = "partial" // A file stands where the content needs a folder.
						}
					}
					for run := range 2 {
						res := recoverLinks(t, false, nil, nil, entries...)
						if res.Status != status {
							t.Fatalf("%s, run %d: %+v", place, run, res)
						}
						wantFile(t, at("srv/42/"+paths[0]), "restored")
						if !same {
							wantLinkTo(t, at("srv/42/"+paths[1]), at("elsewhere"))
						} else if !strings.Contains(linkNotes(res), at("srv/42/"+paths[1])) {
							t.Fatalf("%s, run %d: the link is not named: %+v", place, run, res)
						}
					}
				}
			})
		}
	}
}

// The path of a restored file can lead elsewhere afterwards. What this recovery
// restored still stays where it is.
func TestRecoveryLinks_ARestoredFileStaysWhenItsPathMoves(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", at("probe"))
	for _, dir := range []string{"d1", "d2"} {
		check(t, os.Mkdir(at(dir), 0o755))
	}
	folderLinkOrSkip(t, at("d1"), at("alias"))
	r := &recoveryLinks{kept: map[uint64]string{}, keptToo: map[uint64][]string{}, seed: maphash.MakeSeed(), linkNames: map[string]struct{}{"a": {}}}
	check(t, os.WriteFile(at("alias/a"), nil, 0o600))
	r.restored(manifestFile{}, at("alias/a"))
	check(t, r.create(&recordedLink{dest: at("alias"), target: at("d2")}))
	if _, known := r.restoredAt(at("d1/a")); !known {
		t.Fatal("the restored file is not known at its place")
	}
	if err := r.create(&recordedLink{dest: at("d1/a"), target: at("elsewhere")}); err == nil {
		t.Fatal("a link took the place of the restored file")
	}
}

// The same with a recorded link that changes the path: the content waits for it.
func TestRecoveryLinks_ContentFollowsTheRecordedLink(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", at("probe"))
	for _, dir := range []string{"d1", "d2"} {
		check(t, os.Mkdir(at(dir), 0o755))
	}
	folderLinkOrSkip(t, at("mid"), at("alias"))
	folderLinkOrSkip(t, at("d1"), at("mid"))
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: at("alias/a"), content: "restored"},
		linkFile{path: at("mid"), link: at("d2")},
		linkFile{path: at("d1/a"), link: at("elsewhere")})
	if res.Status != "completed" || res.FilesRestored != 3 {
		t.Fatalf("%+v", res)
	}
	wantFile(t, at("d2/a"), "restored")
	wantLinkTo(t, at("d1/a"), at("elsewhere"))
	wantLinkTo(t, at("mid"), at("d2"))
}

// One folder can have two paths without any link: a bind mount, or on macOS
// the data volume, which also shows below /.
func TestRecoveryLinks_ARestoredFileStaysOnEveryWayToIt(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("needs the two volumes of macOS")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	check(t, err)
	other := "/System/Volumes/Data" + root
	if !sameFolder(root, other) {
		t.Skipf("%s is not on the data volume", root)
	}
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: filepath.Join(other, "a"), content: "restored"},
		linkFile{path: filepath.Join(root, "a"), link: filepath.Join(root, "elsewhere")})
	if res.Status != "completed" || !strings.Contains(linkNotes(res), filepath.Join(root, "a")) {
		t.Fatalf("%+v", res)
	}
	wantFile(t, filepath.Join(root, "a"), "restored")
}

// Another name of the same file is not the restored file: a link that takes
// its place removes no content.
func TestRecoveryLinks_AHardLinkIsAnotherPlace(t *testing.T) {
	root := t.TempDir()
	at := func(p string) string { return filepath.Join(root, filepath.FromSlash(p)) }
	symlinkOrSkip(t, "x", at("probe"))
	check(t, os.Mkdir(at("other"), 0o755))
	check(t, os.WriteFile(at("a"), []byte("of the machine"), 0o600))
	for _, name := range []string{"b", "other/a"} {
		if err := os.Link(at("a"), at(name)); err != nil {
			t.Skipf("no hard links: %v", err)
		}
	}
	res := recoverLinks(t, false, nil, nil,
		linkFile{path: at("a"), content: "restored"},
		linkFile{path: at("b"), link: at("elsewhere")},
		linkFile{path: at("other/a"), link: at("elsewhere")})
	if res.Status != "completed" || res.FilesRestored != 3 {
		t.Fatalf("%+v", res)
	}
	wantFile(t, at("a"), "restored")
	wantLinkTo(t, at("b"), at("elsewhere"))
	wantLinkTo(t, at("other/a"), at("elsewhere"))
}

// anySpelling is the same for all names that the volume of the test takes for
// one. A volume can tell more of them apart, but never fewer.
func TestAnySpelling(t *testing.T) {
	dir, taken, same := t.TempDir(), map[string]bool{}, 0
	for c := rune(1); c < 0x1f000; c++ {
		if unicode.SimpleFold(c) == c && norm.NFKD.String(string(c)) == string(c) && !unicode.In(c, unicode.M, unicode.Cf) || unicode.Is(unicode.Hangul, c) || strings.ContainsRune(`:*?"<>|/\`, c) || strings.ContainsAny(norm.NFKD.String(string(c)), `:*?"<>|/\`) {
			continue
		}
		name := "x" + string(c) + "x"
		f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		switch form := anySpelling(name); {
		case err == nil:
			check(t, f.Close())
			taken[form] = true
		case !os.IsExist(err): // Not a name on this volume.
		case !taken[form]:
			t.Errorf("%+q exists in another spelling, and %q does not tell", name, form)
		default:
			same++
		}
	}
	t.Logf("%d names, %d more are spellings of them", len(taken), same)
}

func TestCanBeShort(t *testing.T) {
	for name, want := range map[string]bool{
		"PROGRA~1": true, "LONGNA~1.TXT": true, "A1B2C3~12": false, "AB12CD~1.x": true, "ab~3": true,
		"config": false, "file~": false, "file.~1~": false, "a longer name~1": false, "~a": false, "": false,
	} {
		if got := canBeShort(name); got != want {
			t.Errorf("%q: %v, want %v", name, got, want)
		}
	}
}
