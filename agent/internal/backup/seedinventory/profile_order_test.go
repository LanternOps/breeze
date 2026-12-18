package seedinventory

import "testing"

func TestProfileFilesFirst(t *testing.T) {
	for _, tc := range []struct {
		root, rel string
		want      bool
	}{
		{`C:\`, "Users/ann/report.docx", true},
		{`C:\`, "users/ann/report.docx", true},
		{`C:\Users\ann`, "report.docx", true},
		{`C:\`, "Users/desktop.ini", false},
		{`C:\`, "Windows/system.ini", false},
		{`D:\PowerUsers\x`, "a", false},
		{"/", "home/ann/a", true},
		{"/srv", "a", false},
	} {
		s := &store{Options: Options{LiveRoots: []string{tc.root}}}
		it, err := s.item(Record{Path: "path_0/" + tc.rel, Size: 9})
		if err != nil {
			t.Fatal(err)
		}
		if it.profile != tc.want {
			t.Errorf("%s + %s: profile %t, want %t", tc.root, tc.rel, it.profile, tc.want)
		}
		if small := (item{Record: Record{Path: "path_0/a", Size: 1}}); less(it, small) != tc.want {
			t.Errorf("%s + %s: wrong order against a smaller file", tc.root, tc.rel)
		}
	}
}
