//go:build windows

package desktop

import (
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// atDepth calls f with n more frames on the stack.
//
//go:noinline
func atDepth(n int, f func()) byte {
	var frame [48]byte
	frame[n%len(frame)] = byte(n)
	if n == 0 {
		f()
	} else {
		frame[0] += atDepth(n-1, f)
	}
	return frame[n%len(frame)]
}

// A COM method writes its result through a pointer that the helper takes as a
// uintptr. When the goroutine's stack grows inside the helper, Go moves the
// caller's variables, and the method would write to the old address. Each depth
// starts on a fresh stack, so some of them grow exactly there.
func TestComResultSurvivesStackGrowth(t *testing.T) {
	// Stands in for a COM method: reads its first argument, writes the second.
	proc := windows.NewLazySystemDLL("kernel32.dll").NewProc("FileTimeToLocalFileTime")
	vtable := [1]uintptr{proc.Addr()}
	object := &struct{ vtable *[1]uintptr }{&vtable}

	for name, call := range map[string]func() uintptr{
		"comCall": func() (out uintptr) {
			_, _ = comCall(uintptr(unsafe.Pointer(object)), 0, uintptr(unsafe.Pointer(&out)))
			return out
		},
		"amfCall": func() (out uintptr) {
			amfCall(uintptr(unsafe.Pointer(object)), 0, uintptr(unsafe.Pointer(&out)))
			return out
		},
	} {
		t.Run(name, func(t *testing.T) {
			const depths = 400
			lost := 0
			for n := range depths {
				result := make(chan uintptr)
				go func() {
					var out uintptr
					atDepth(n, func() { out = call() })
					result <- out
				}()
				if <-result == 0 {
					lost++
				}
			}
			if lost > 0 {
				t.Errorf("the result was lost in %d of %d calls", lost, depths)
			}
		})
	}
}
