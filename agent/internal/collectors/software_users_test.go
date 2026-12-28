package collectors

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	testUserA = "S-1-5-21-1-2-3-1001"
	testUserB = "S-1-12-1-11-22-33-44"
)

// fakeUserDevice is a device whose users sign in and out between two inventories.
type fakeUserDevice struct {
	hives    []string
	software map[string][]SoftwareItem
	readErr  map[string]error
	profiles map[string]bool
	lookErr  error
	cache    string
}

func (d *fakeUserDevice) source() userSoftwareSource {
	return userSoftwareSource{
		scope:       SoftwareScopeUser,
		loadedHives: func() ([]string, error) { return d.hives, nil },
		readHive: func(sid string) ([]SoftwareItem, error) {
			return d.software[sid], d.readErr[sid]
		},
		profileExists: func(sid string) (bool, error) { return d.profiles[sid], d.lookErr },
		cachePath:     d.cache,
	}
}

func (d *fakeUserDevice) names(t *testing.T) []string {
	t.Helper()
	items, err := d.source().collect()
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, item := range items {
		if item.Scope != SoftwareScopeUser {
			t.Fatalf("item without user scope: %#v", item)
		}
		names = append(names, item.Name+" "+item.Version)
	}
	return names
}

func newFakeUserDevice(t *testing.T) *fakeUserDevice {
	return &fakeUserDevice{
		hives: []string{".DEFAULT", "S-1-5-18", testUserA, testUserA + "_Classes", testUserB},
		software: map[string][]SoftwareItem{
			"S-1-5-18": {{Name: "System tool", Version: "1"}},
			testUserA:  {{Name: "Zoom", Version: "6.1", InstallLocation: `C:\Users\alice\AppData\Roaming\Zoom`, UninstallString: `C:\Users\alice\AppData\u.exe`}},
			testUserB:  {{Name: "Zoom", Version: "6.2"}},
		},
		readErr:  map[string]error{},
		profiles: map[string]bool{testUserA: true, testUserB: true},
		cache:    filepath.Join(t.TempDir(), "data", "user_software.json"),
	}
}

func TestUserSoftwareListsEveryPersonAndVersion(t *testing.T) {
	d := newFakeUserDevice(t)
	if got, want := d.names(t), []string{"Zoom 6.2", "Zoom 6.1"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestUserSoftwareNeverNamesTheUser(t *testing.T) {
	d := newFakeUserDevice(t)
	items, err := d.source().collect()
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.InstallLocation != "" || item.UninstallString != "" {
			t.Fatalf("a path of the user's profile is reported: %#v", item)
		}
	}
	data, err := os.ReadFile(d.cache)
	if err != nil || strings.Contains(string(data), "alice") {
		t.Fatalf("cache=%s err=%v", data, err)
	}
}

func TestUserSoftwareKeepsSignedOutUsersUntilTheProfileIsGone(t *testing.T) {
	d := newFakeUserDevice(t)
	d.names(t)

	// Signed out; every collect builds a new source, as after an agent restart.
	d.hives = []string{testUserB}
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.2", "Zoom 6.1"}) {
		t.Fatalf("signed out: %v", got)
	}
	// The hive was unloaded between the listing and the read.
	d.hives = []string{testUserA, testUserB}
	d.readErr[testUserA] = errUserHiveNotLoaded
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.2", "Zoom 6.1"}) {
		t.Fatalf("signed out while reading: %v", got)
	}
	d.hives = []string{testUserB}
	d.profiles[testUserA] = false
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.2"}) {
		t.Fatalf("profile deleted: %v", got)
	}
	d.profiles[testUserA] = true
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.2"}) {
		t.Fatalf("a deleted profile came back from the cache: %v", got)
	}
}

func TestUserSoftwareDropsAnUninstalledProgram(t *testing.T) {
	d := newFakeUserDevice(t)
	d.names(t)
	d.software[testUserA] = nil
	d.names(t)
	d.hives = []string{testUserB}
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.2"}) {
		t.Fatalf("got %v", got)
	}
}

func TestUserSoftwareKeepsTheLastListOfAUserWhoCannotBeRead(t *testing.T) {
	d := newFakeUserDevice(t)
	d.names(t)

	// A new version of B is reported although A's hive is damaged.
	d.readErr[testUserA] = errors.New("registry corrupt")
	d.software[testUserA] = nil
	d.software[testUserB] = []SoftwareItem{{Name: "Zoom", Version: "6.3"}}
	for range 2 { // the kept list is saved again
		if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.3", "Zoom 6.1"}) {
			t.Fatalf("damaged hive: %v", got)
		}
	}
	// Signed out, and the profile list cannot be read.
	d.hives, d.lookErr = []string{testUserB}, errors.New("access denied")
	if got := d.names(t); !reflect.DeepEqual(got, []string{"Zoom 6.3", "Zoom 6.1"}) {
		t.Fatalf("unknown profile: %v", got)
	}
}

func TestUserSoftwareFailsWithoutTheHiveListOrTheCache(t *testing.T) {
	d := newFakeUserDevice(t)
	d.names(t)
	before, _ := os.ReadFile(d.cache)
	source := d.source()
	source.loadedHives = func() ([]string, error) { return nil, errors.New("access denied") }
	if items, err := source.collect(); err == nil || items != nil {
		t.Fatalf("no hive list: items=%v err=%v", items, err)
	}
	if after, _ := os.ReadFile(d.cache); string(after) != string(before) {
		t.Fatal("a failed read changed the last known programs")
	}

	d.cache = t.TempDir() // a directory: it exists, but reading it fails
	if items, err := d.source().collect(); err == nil || items != nil {
		t.Fatalf("unreadable cache: items=%v err=%v", items, err)
	}
}

func TestUserSoftwareLimitsOneUser(t *testing.T) {
	d := newFakeUserDevice(t)
	many := make([]SoftwareItem, 3*maxSoftwarePerUser)
	for i := range many {
		many[i] = SoftwareItem{Name: "Program", Version: strconv.Itoa(i)}
	}
	d.software[testUserA] = many
	for _, hives := range [][]string{{testUserA, testUserB}, {testUserB}} { // read, then from the cache
		d.hives = hives
		got := d.names(t)
		if len(got) != maxSoftwarePerUser+1 || got[0] != "Zoom 6.2" {
			t.Fatalf("got %d entries, first %q", len(got), got[0])
		}
	}
}

func TestFitUserSoftwareKeepsTheReportBelowItsLimit(t *testing.T) {
	users := make([]SoftwareItem, 200)
	for i := range users {
		users[i] = SoftwareItem{Name: "User program", Version: strconv.Itoa(i)}
	}
	machine := softwareSourceResult{Source: "machine", Items: make([]SoftwareItem, collectorResultLimit-100)}
	for i := range machine.Items {
		machine.Items[i] = SoftwareItem{Name: "Program", Version: strconv.Itoa(i)}
	}
	if got := fitUserSoftware(users[:99], []softwareSourceResult{machine}); len(got) != 99 {
		t.Fatalf("everything fits: %d", len(got))
	}
	fitted := fitUserSoftware(users, []softwareSourceResult{machine})
	observation := buildSoftwareObservation("test", []softwareSourceResult{machine, {Source: "users", Items: fitted}}, time.Now, func() string { return "id" })
	if len(fitted) != 99 || observation.Truncated || observation.Completeness != SoftwareInventoryComplete {
		t.Fatalf("fitted=%d truncated=%t completeness=%s", len(fitted), observation.Truncated, observation.Completeness)
	}
	machine.Items = make([]SoftwareItem, collectorResultLimit)
	if got := fitUserSoftware(users, []softwareSourceResult{machine}); len(got) != 0 {
		t.Fatalf("no room left: %d", len(got))
	}
}

func TestUserSoftwareSurvivesADamagedCache(t *testing.T) {
	d := newFakeUserDevice(t)
	d.names(t)
	if err := os.WriteFile(d.cache, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := d.names(t); len(got) != 2 {
		t.Fatalf("got %v", got)
	}
}

func TestMachineScopeSoftwareLeavesUserProgramsOut(t *testing.T) {
	got := machineScopeSoftware([]SoftwareItem{{Name: "Zoom", Scope: SoftwareScopeUser}, {Name: "7-Zip"}})
	if len(got) != 1 || got[0].Name != "7-Zip" {
		t.Fatalf("got %#v", got)
	}
}
