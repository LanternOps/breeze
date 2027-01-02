//go:build windows

package hwhealth

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// wellKnownDirs lists the vendors' own install folders. The three in the drive
// root are searched only for the tool they are named after.
func wellKnownDirs(names []string) []string {
	dirs := []string{}
	for _, key := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
		root := os.Getenv(key)
		if root == "" {
			continue
		}
		for _, suffix := range []string{
			`Dell\SysMgt\oma\bin`,
			`Dell\SysMgt\iDRAC Tools`,
			`Smart Storage Administrator\ssacli\bin`,
			`Compaq\Hpacucli\Bin`,
			`Adaptec\maxView Storage Manager`,
			`smartmontools\bin`,
		} {
			dirs = append(dirs, filepath.Join(root, suffix))
		}
	}
	for _, dir := range []string{`C:\storcli`, `C:\perccli`, `C:\MegaCli`} {
		tool := strings.ToLower(filepath.Base(dir))
		if slices.ContainsFunc(names, func(name string) bool { return strings.HasPrefix(strings.ToLower(name), tool) }) {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}
