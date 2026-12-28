package backup

import "testing"

func shareSeedParent(t *testing.T, path string) func() {
	grantEveryoneWrite(t, path)
	before := daclString(t, path)
	return func() {
		if daclString(t, path) != before {
			t.Fatal("changed permissions")
		}
	}
}
