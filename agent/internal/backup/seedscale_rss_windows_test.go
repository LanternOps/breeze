//go:build windows

package backup

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Go's Windows monotonic clock can return the same tick across a short
// phase. Use the high-resolution performance counter for elapsed times.
type seedScaleStamp int64

var (
	seedScaleKernel             = windows.NewLazySystemDLL("kernel32.dll")
	seedScalePerformanceCounter = seedScaleKernel.NewProc("QueryPerformanceCounter")
	seedScaleFrequency          = seedScaleKernel.NewProc("QueryPerformanceFrequency")
	seedScaleMemoryInfo         = seedScaleKernel.NewProc("K32GetProcessMemoryInfo")
)

func seedScaleNow() seedScaleStamp {
	var ticks seedScaleStamp
	if ok, _, err := seedScalePerformanceCounter.Call(uintptr(unsafe.Pointer(&ticks))); ok == 0 {
		panic(fmt.Errorf("QueryPerformanceCounter: %w", err))
	}
	return ticks
}

func seedScaleSeconds(start, end seedScaleStamp) float64 {
	var hz int64
	if ok, _, err := seedScaleFrequency.Call(uintptr(unsafe.Pointer(&hz))); ok == 0 || hz <= 0 {
		panic(fmt.Errorf("QueryPerformanceFrequency: %w", err))
	}
	return float64(end-start) / float64(hz)
}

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
