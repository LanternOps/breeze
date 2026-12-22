// Package bitlockerwmi reads and changes BitLocker on the system volume through
// the Win32_EncryptableVolume WMI class, in process (go-ole), for the restart
// suspend (#12321). Every method returns a result code, so a call either
// completes or says why; there is no killed PowerShell whose change lands later.
//
// This file holds the platform-independent decisions, tested on every OS.
package bitlockerwmi

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

// errorClass sorts a WMI failure into what the restart step does with it.
type errorClass int

const (
	classReadFailed   errorClass = iota // refuse the restart on a protected PC
	classNotInstalled                   // BitLocker's WMI provider is absent: restart as usual
)

func (c errorClass) String() string {
	if c == classNotInstalled {
		return "not installed"
	}
	return "read failed"
}

const (
	wbemInvalidNamespace = 0x8004100E
	wbemInvalidClass     = 0x80041010
)

// classify decides whether a WMI error means "BitLocker is not installed".
// codes are the HRESULT and EXCEPINFO scode from the COM error; text is its
// message, matched as a fallback because go-ole does not always surface the
// scode. Only a missing namespace or class counts. Everything else, including
// WBEM_E_NOT_FOUND (a damaged WMI repository can return it on a PIN machine),
// is a failed read: an encrypted PC must never restart unsuspended because a
// read failed.
func classify(codes []uint32, text string) errorClass {
	for _, c := range codes {
		switch c {
		case wbemInvalidNamespace, wbemInvalidClass:
			return classNotInstalled
		}
	}
	lower := strings.ToLower(text)
	if strings.Contains(lower, "invalid namespace") || strings.Contains(lower, "invalid class") {
		return classNotInstalled
	}
	return classReadFailed
}

// stage says how far a WMI call got. Only a failure to reach the provider
// (connecting, querying for the volume) can mean "not installed"; once the
// volume was found, any error — whatever its code — is a failed read.
type stage int

const (
	stageConnect stage = iota
	stageVolume
)

func classifyAt(s stage, codes []uint32, text string) errorClass {
	if s != stageConnect {
		return classReadFailed
	}
	return classify(codes, text)
}

// stringsFromValues checks that every element of a CIM string array is a
// string. WMI hands arrays to scripting clients as arrays of VARIANTs.
func stringsFromValues(vals []any) ([]string, error) {
	out := make([]string, 0, len(vals))
	for i, v := range vals {
		s, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("element %d is %T, not a string", i, v)
		}
		out = append(out, s)
	}
	return out, nil
}

// Key protector types that need someone at the keyboard at startup: TPM and
// PIN (4), TPM and startup key (5), TPM, PIN and startup key (6).
var pinProtectorTypes = []uint32{4, 5, 6}

func protectorNeedsPIN(types []uint32) bool {
	for _, t := range types {
		if slices.Contains(pinProtectorTypes, t) {
			return true
		}
	}
	return false
}

// methodError is a Win32_EncryptableVolume method that returned a non-zero
// ReturnValue (an HRESULT such as FVE_E_*).
type methodError struct {
	Method string
	Code   uint32
}

func (e *methodError) Error() string {
	return fmt.Sprintf("%s returned %#x", e.Method, e.Code)
}

func checkReturn(method string, rv uint32) error {
	if rv == 0 {
		return nil
	}
	return &methodError{Method: method, Code: rv}
}

// ConversionStatus 0 is FullyDecrypted. ProtectionStatus 0 is off (on an
// encrypted volume: suspended), 1 is on, 2 is unknown (a locked volume).
const (
	conversionFullyDecrypted = 0
	protectionOff            = 0
	protectionOn             = 1
)

func statusFrom(conversion, protection, remaining uint32, needsPIN bool) (restartsuspend.Status, error) {
	return statusFromCount(conversion, protection, remaining, true, needsPIN)
}

// statusFromCount is statusFrom when the suspend count may be unreadable.
// Protection off on an encrypted volume whose count cannot be read (a clear key
// waiting for activation, an indefinite suspension) is reported as suspended
// with Remaining -1: someone else's suspension, which the restart step leaves
// alone, never a failed read.
func statusFromCount(conversion, protection, remaining uint32, remainingKnown, needsPIN bool) (restartsuspend.Status, error) {
	if conversion == conversionFullyDecrypted {
		return restartsuspend.Status{Installed: true}, nil
	}
	switch protection {
	case protectionOn:
		return restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: needsPIN}, nil
	case protectionOff:
		r := int(remaining)
		if !remainingKnown {
			r = -1
		}
		return restartsuspend.Status{Installed: true, Suspended: true, Remaining: r, NeedsPIN: needsPIN}, nil
	default:
		return restartsuspend.Status{}, fmt.Errorf("protection status is unknown (%d)", protection)
	}
}

// suspendCountArg validates the DisableCount for DisableKeyProtectors. 0 would
// mean "suspended until someone resumes it", so it is refused like any value
// outside 1..15, the method's documented range.
func suspendCountArg(count int) (int32, error) {
	if count < 1 || count > 15 {
		return 0, fmt.Errorf("suspend count %d is outside 1..15", count)
	}
	return int32(count), nil
}

var driveLetter = regexp.MustCompile(`^[A-Za-z]:$`)

// systemDrive validates %SystemDrive%; empty means C:.
func systemDrive(env string) (string, error) {
	if env == "" {
		return "C:", nil
	}
	if !driveLetter.MatchString(env) {
		return "", fmt.Errorf("unexpected system drive %q", env)
	}
	return strings.ToUpper(env), nil
}
