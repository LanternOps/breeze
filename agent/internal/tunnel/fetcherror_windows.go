package tunnel

import "syscall"

func systemErrnoKind(number syscall.Errno) errnoKind { return windowsErrnoKind(uintptr(number)) }
