//go:build windows

package gatewayproof

import (
	"context"
	"net/netip"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The offsets are derived by hand from netioapi.h (MIB_IPNET_ROW2 after a
// 28-byte SOCKADDR_INET) and also asserted at compile time in prove_windows.go;
// this test re-asserts them under the native toolchain. That they match what
// Windows writes was shown in the lab, where the row returned the real MAC.
func TestMibIpnetRow2Layout(t *testing.T) {
	var r mibIpnetRow2
	if got := unsafe.Sizeof(r); got != 88 {
		t.Errorf("Sizeof = %d, want 88", got)
	}
	for name, tc := range map[string]struct{ got, want uintptr }{
		"InterfaceIndex":        {unsafe.Offsetof(r.InterfaceIndex), 28},
		"InterfaceLuid":         {unsafe.Offsetof(r.InterfaceLuid), 32},
		"PhysicalAddress":       {unsafe.Offsetof(r.PhysicalAddress), 40},
		"PhysicalAddressLength": {unsafe.Offsetof(r.PhysicalAddressLength), 72},
		"State":                 {unsafe.Offsetof(r.State), 76},
		"Flags":                 {unsafe.Offsetof(r.Flags), 80},
		"ReachabilityTime":      {unsafe.Offsetof(r.ReachabilityTime), 84},
	} {
		if tc.got != tc.want {
			t.Errorf("Offsetof(%s) = %d, want %d", name, tc.got, tc.want)
		}
	}
}

func TestIphlpapiProcsResolve(t *testing.T) {
	for _, p := range []interface {
		Find() error
	}{procResolveIpNetEntry2, procGetIpNetEntry2, procDeleteIpNetEntry2} {
		if err := p.Find(); err != nil {
			t.Errorf("Find: %v", err)
		}
	}
}

func TestProveWindows_RejectsBeforeCalling(t *testing.T) {
	before := procCalls.Load()
	_, err := Prove(context.Background(), Interface{Name: "Ethernet", Index: 0, Source: netip.MustParseAddr("192.168.1.57")},
		netip.MustParseAddr("192.168.1.1"))
	if err == nil {
		t.Fatal("Index 0 accepted")
	}
	if n := procCalls.Load() - before; n != 0 {
		t.Fatalf("%d iphlpapi calls before the request was rejected", n)
	}
}

// callProc checks Find() first: an export missing on an older Windows build is
// an error. LazyProc.Call on its own would panic.
func TestCallProc_MissingExportIsAnError(t *testing.T) {
	code, err := callProc(iphlpapi.NewProc("BreezeNoSuchExport"))
	if err == nil || code != 0 {
		t.Fatalf("callProc = %d, %v; want an error", code, err)
	}
}

// A resolve can outlive the caller's deadline and still write its row, so no
// two calls may share one.
func TestWindowsOps_EveryCallHasItsOwnRow(t *testing.T) {
	o := windowsOps{index: 7, gateway: netip.MustParseAddr("192.168.1.1")}
	first, second := o.row(), o.row()
	if first == second {
		t.Fatal("two calls share one MIB_IPNET_ROW2")
	}
	first.PhysicalAddressLength = 6
	if second.PhysicalAddressLength != 0 || o.row().PhysicalAddressLength != 0 {
		t.Fatal("a write to one call's row is visible in another's")
	}
}

// SOCKADDR_IN inside SOCKADDR_INET: family AF_INET (2, little-endian) at 0,
// port 0 at 2, the address bytes in network order at 4, zero after.
func TestSetSockaddrInet4Layout(t *testing.T) {
	var sa windows.RawSockaddrInet
	for i := range sa.Data {
		sa.Data[i] = 0xffffffff // must be cleared
	}
	setSockaddrInet4(&sa, netip.MustParseAddr("192.168.1.1"))
	b := (*[28]byte)(unsafe.Pointer(&sa))
	want := [28]byte{2, 0, 0, 0, 192, 168, 1, 1}
	if *b != want {
		t.Fatalf("SOCKADDR_INET bytes = % x\nwant                % x", b[:], want[:])
	}
	r := windowsOps{index: 7, gateway: netip.MustParseAddr("192.168.1.1")}.row()
	if r.InterfaceIndex != 7 || r.Address != sa {
		t.Fatalf("row = %+v", r)
	}
}
