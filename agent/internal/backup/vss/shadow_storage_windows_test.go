//go:build windows

package vss

import (
	"context"
	"testing"
	"time"
)

func TestVolumeNamesOfTheSystemDrive(t *testing.T) {
	drive := systemVolume(t)
	id, err := volumeID(drive)
	if err != nil {
		t.Fatal(err)
	}
	if got := driveOfVolume(id); got != drive {
		t.Errorf("%s is %s, which is named %q", drive, id, got)
	}
	if free, err := freeOnVolume(id); err != nil || free <= 0 {
		t.Errorf("free %d: %v", free, err)
	}
	if got := driveOfVolume(`\\?\Volume{00000000-0000-0000-0000-000000000000}\`); got != "" {
		t.Errorf("an unknown volume is named %q", got)
	}
}

func TestLive_ReadShadowStorage(t *testing.T) {
	requireLiveVSS(t)
	drive := systemVolume(t)
	p := NewProvider(DefaultConfig())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	session, err := p.CreateShadowCopy(ctx, []string{drive})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := p.ReleaseShadowCopy(session); err != nil {
			t.Error(err)
		}
	}()
	start := time.Now()
	found, err := p.(ShadowStorageReader).ReadShadowStorage([]string{drive})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v in %s, compare with: vssadmin list shadowstorage /For=%s", found, time.Since(start), drive)
	if s := found[drive]; s.Volume != drive || s.StorageVolume == "" || s.UsedBytes <= 0 || s.FreeBytes < 0 {
		t.Errorf("%+v", s)
	}
}
