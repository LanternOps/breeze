package security

import (
	"os"
	"path/filepath"
	"testing"
)

const ransomNoteSigName = "Ransomware-Note"

func ransomNoteHit(threats []Threat) bool {
	for _, th := range threats {
		if th.Name == ransomNoteSigName {
			return true
		}
	}
	return false
}

// Issue #12986: the ransom-note signature matched the bare tokens "recover"
// and "decrypt" anywhere in the full path, so the stock Windows shortcut
// "Administrative Tools\RecoveryDrive.lnk" was reported as ransomware. The
// signature must match ransom-note-shaped FILE NAMES only, and only for
// note-type extensions.
func TestRansomNoteSignatureMatchesNoteNamesOnly(t *testing.T) {
	adminTools := filepath.Join("C:", "ProgramData", "Microsoft", "Windows", "Start Menu", "Programs", "Administrative Tools")
	docs := filepath.Join("C:", "Users", "alice", "Documents")

	cases := []struct {
		name string
		path string
		want bool
	}{
		// True positives: well-known ransom-note file names.
		{"djvu readme note", filepath.Join(docs, "_readme.txt"), true},
		{"how_to_decrypt txt", filepath.Join(docs, "how_to_decrypt.txt"), true},
		{"how_to_decrypt upper case", filepath.Join(docs, "HOW_TO_DECRYPT.TXT"), true},
		{"how-to-decrypt hyphenated html", filepath.Join(docs, "How-To-Decrypt.html"), true},
		{"how to decrypt with spaces", filepath.Join(docs, "How To Decrypt Files.txt"), true},
		{"decorated how_to_decrypt", filepath.Join(docs, "!!!HOW_TO_DECRYPT!!!.txt"), true},
		{"help_decrypt html", filepath.Join(docs, "HELP_DECRYPT.HTML"), true},
		{"decrypt instructions hta", filepath.Join(docs, "DECRYPT_INSTRUCTIONS.hta"), true},
		{"decrypt my files htm", filepath.Join(docs, "#DECRYPT_MY_FILES#.htm"), true},
		{"recover files txt", filepath.Join(docs, "RECOVER-FILES.txt"), true},
		{"how to recover files rtf", filepath.Join(docs, "HOW_TO_RECOVER_FILES.rtf"), true},
		{"recover your files txt", filepath.Join(docs, "recover_your_files.txt"), true},
		{"decryption instructions txt", filepath.Join(docs, "DECRYPTION_INSTRUCTIONS.txt"), true},
		{"how to recover data html", filepath.Join(docs, "HOW_TO_RECOVER_DATA.html"), true},
		{"decorated readme prefix", filepath.Join(docs, "!_README_!.txt"), true},
		{"note dropped inside a recover folder", filepath.Join("C:", "recover", "HOW_TO_DECRYPT.txt"), true},

		// False positives from the issue: a .lnk shortcut, a file under a
		// Recovery folder, a normal document with "recover" in its name.
		{"stock RecoveryDrive shortcut", filepath.Join(adminTools, "RecoveryDrive.lnk"), false},
		{"file under Recovery folder", filepath.Join("C:", "Recovery", "WindowsRE", "ReAgent.xml"), false},
		{"text file under Recovery folder", filepath.Join("C:", "Recovery", "notes.txt"), false},
		{"text file under decrypt folder", filepath.Join("C:", "tools", "decrypt", "readme.txt"), false},
		{"document with recover in name", filepath.Join(docs, "recovery_plan.docx"), false},
		{"text document with recover in name", filepath.Join(docs, "recover notes.txt"), false},
		{"text document with decrypt in name", filepath.Join(docs, "decrypt_notes.txt"), false},
		{"text document recovery codes", filepath.Join(docs, "github-recovery-codes.txt"), false},
		{"ransom-note name with non-note extension", filepath.Join(docs, "how_to_decrypt.lnk"), false},
		{"note name behind a second extension", filepath.Join(docs, "how_to_decrypt.txt.lnk"), false},
		{"extension only", filepath.Join(docs, ".txt"), false},
		{"separators only", filepath.Join(docs, "___.txt"), false},
		{"ordinary readme", filepath.Join(docs, "readme.txt"), false},
		{"project readme", filepath.Join(docs, "project_readme.txt"), false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			threats, err := scanFileForThreats(tc.path, 0, nil, scanOptionsForTest())
			if err != nil {
				t.Fatalf("scanFileForThreats: %v", err)
			}
			if got := ransomNoteHit(threats); got != tc.want {
				t.Fatalf("ransom-note match for %q = %v, want %v (threats: %+v)", tc.path, got, tc.want, threats)
			}
		})
	}
}

// End to end through the directory walk: the exact layout from the issue
// (the shortcut under Administrative Tools, plus a Recovery folder) yields no
// ransom-note threat, while a real note next to them is still found.
func TestDetectThreatsRansomNoteIgnoresRecoveryShortcutAndFolder(t *testing.T) {
	root := t.TempDir()
	adminTools := filepath.Join(root, "Start Menu", "Programs", "Administrative Tools")
	recovery := filepath.Join(root, "Recovery", "WindowsRE")
	for _, dir := range []string{adminTools, recovery} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
	}
	benign := []string{
		filepath.Join(adminTools, "RecoveryDrive.lnk"),
		filepath.Join(recovery, "ReAgent.xml"),
		filepath.Join(root, "Recovery", "notes.txt"),
	}
	note := filepath.Join(root, "HOW_TO_DECRYPT.txt")
	for _, p := range append(benign, note) {
		if err := os.WriteFile(p, []byte("content"), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	threats, err := detectThreats([]string{root}, scanOptionsForTest())
	if err != nil {
		t.Fatalf("detectThreats: %v", err)
	}
	if len(threats) != 1 {
		t.Fatalf("got %d threats, want exactly the real note: %+v", len(threats), threats)
	}
	if threats[0].Name != ransomNoteSigName || threats[0].Path != note {
		t.Fatalf("threat = %+v, want %s at %s", threats[0], ransomNoteSigName, note)
	}
}
