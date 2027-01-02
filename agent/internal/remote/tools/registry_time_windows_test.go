//go:build windows

package tools

import (
	"encoding/json"
	"testing"
	"time"

	"golang.org/x/sys/windows/registry"
)

// #11970: reading a key says when it was last written, for the key itself and
// for the keys below it.
func TestRegistryReadsCarryTheLastWriteTime(t *testing.T) {
	const parent = `SOFTWARE\BreezeRegistryTimeTest`
	const child = parent + `\Child`
	before := time.Now().Add(-2 * time.Second)
	key, _, err := registry.CreateKey(registry.CURRENT_USER, child, registry.SET_VALUE)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = registry.DeleteKey(registry.CURRENT_USER, child)
		_ = registry.DeleteKey(registry.CURRENT_USER, parent)
	})
	if err := key.SetStringValue("Name", "x"); err != nil {
		t.Fatal(err)
	}
	if err := key.Close(); err != nil {
		t.Fatal(err)
	}

	check := func(what, text string) {
		t.Helper()
		at, err := time.Parse(time.RFC3339, text)
		if err != nil {
			t.Fatalf("%s: %q: %v", what, text, err)
		}
		if at.Before(before.Truncate(time.Second)) || at.After(time.Now().Add(time.Second)) {
			t.Errorf("%s: %s is not the time of the write", what, text)
		}
	}

	var values RegistryValuesResponse
	result := listRegistryValuesOS("HKCU", child, time.Now())
	if err := json.Unmarshal([]byte(result.Stdout), &values); err != nil {
		t.Fatalf("%v: %s %s", err, result.Stdout, result.Error)
	}
	if len(values.Values) != 1 {
		t.Fatalf("values = %+v", values.Values)
	}
	check("the key", values.LastModified)

	var keys RegistryKeysResponse
	result = listRegistryKeysOS("HKCU", parent, time.Now())
	if err := json.Unmarshal([]byte(result.Stdout), &keys); err != nil {
		t.Fatalf("%v: %s %s", err, result.Stdout, result.Error)
	}
	if len(keys.Keys) != 1 {
		t.Fatalf("keys = %+v", keys.Keys)
	}
	check("the key below", keys.Keys[0].LastModified)
}
