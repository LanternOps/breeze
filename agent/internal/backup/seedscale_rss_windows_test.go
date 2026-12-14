//go:build windows

package backup

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// seedScaleMemoryCounters mirrors PROCESS_MEMORY_COUNTERS.
type seedScaleMemoryCounters struct {
	cb                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
}

var seedScaleMemoryInfo = windows.NewLazySystemDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

// seedScaleRSSBytes is the process's peak working set. 0 if unavailable.
func seedScaleRSSBytes() uint64 {
	if seedScaleMemoryInfo.Find() != nil {
		return 0
	}
	var c seedScaleMemoryCounters
	c.cb = uint32(unsafe.Sizeof(c))
	r, _, _ := seedScaleMemoryInfo.Call(uintptr(windows.CurrentProcess()), uintptr(unsafe.Pointer(&c)), uintptr(c.cb))
	if r == 0 {
		return 0
	}
	return uint64(c.PeakWorkingSetSize)
}

func seedScaleSparse(f *os.File, size int64) error {
	var returned uint32
	if err := windows.DeviceIoControl(windows.Handle(f.Fd()), windows.FSCTL_SET_SPARSE, nil, 0, nil, 0, &returned, nil); err != nil {
		return err
	}
	return f.Truncate(size)
}

func seedScaleCapacity(dir string, bytes, _ uint64) error {
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	var free uint64
	if err := windows.GetDiskFreeSpaceEx(p, &free, nil, nil); err != nil {
		return err
	}
	if free < bytes {
		return fmt.Errorf("%s: need %d free bytes, have %d", dir, bytes, free)
	}
	return nil
}
