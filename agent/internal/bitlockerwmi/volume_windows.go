//go:build windows

package bitlockerwmi

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"sync"

	ole "github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

const (
	namespace = `root\CIMV2\Security\MicrosoftVolumeEncryption`

	// COM HRESULTs from CoInitializeEx that are not failures.
	hrSFalse         = 0x1        // already initialized on this thread; still owes CoUninitialize
	hrRPCChangedMode = 0x80010106 // initialized in the other model; usable, not ours to undo
)

// errNoVolume: the provider answered but lists no volume for the system drive.
var errNoVolume = errors.New("no Win32_EncryptableVolume for the system drive")

// errBusy is returned while an earlier call that was given up on is still
// running: COM calls cannot be cancelled, and a second one would only queue
// behind the wedged one.
var errBusy = errors.New("an earlier BitLocker WMI call has not returned; not starting another")

type wmiVolume struct {
	// mu is taken with TryLock: a call the guard gave up on may still be
	// running, and a second call would only queue behind it.
	mu sync.Mutex
}

func newVolume() restartsuspend.Volume { return &wmiVolume{} }

// comError carries the HRESULT and EXCEPINFO scode of a go-ole failure, and
// how far the call got (only a stageConnect failure can mean "not installed").
type comError struct {
	stage stage
	step  string
	codes []uint32
	err   error
}

func (e *comError) Error() string {
	if len(e.codes) == 0 {
		return fmt.Sprintf("%s: %v", e.step, e.err)
	}
	return fmt.Sprintf("%s: HRESULT %#x: %v", e.step, e.codes, e.err)
}

func (e *comError) Unwrap() error { return e.err }

// wrap marks an error raised after the volume was found.
func wrap(step string, err error) error { return wrapAt(stageVolume, step, err) }

// wrapConnect marks an error raised while reaching the provider.
func wrapConnect(step string, err error) error { return wrapAt(stageConnect, step, err) }

func wrapAt(s stage, step string, err error) error {
	var oleErr *ole.OleError
	if !errors.As(err, &oleErr) {
		return &comError{stage: s, step: step, err: err}
	}
	codes := []uint32{uint32(oleErr.Code())}
	if info, ok := oleErr.SubError().(ole.EXCEPINFO); ok {
		codes = append(codes, info.SCODE())
	}
	return &comError{stage: s, step: step, codes: codes, err: err}
}

// volumeCtx is what a call gets: the provider connection, for the class's
// method definitions, and the system drive's instance.
type volumeCtx struct {
	services *ole.IDispatch
	vol      *ole.IDispatch
}

// run connects to the BitLocker provider on a locked OS thread and hands fn
// the system drive's Win32_EncryptableVolume instance.
func (v *wmiVolume) run(fn func(c volumeCtx) error) error {
	if !v.mu.TryLock() {
		return errBusy
	}
	defer v.mu.Unlock()

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err != nil {
		var oleErr *ole.OleError
		if !errors.As(err, &oleErr) {
			return wrapConnect("initialize COM", err)
		}
		switch uint32(oleErr.Code()) {
		case hrSFalse:
			defer ole.CoUninitialize()
		case hrRPCChangedMode:
		default:
			return wrapConnect("initialize COM", err)
		}
	} else {
		defer ole.CoUninitialize()
	}

	drive, err := systemDrive(os.Getenv("SystemDrive"))
	if err != nil {
		return err
	}

	unknown, err := oleutil.CreateObject("WbemScripting.SWbemLocator")
	if err != nil {
		return wrapConnect("create the WMI locator", err)
	}
	defer unknown.Release()
	locator, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return wrapConnect("query the WMI locator", err)
	}
	defer locator.Release()

	services, err := dispatchCall(locator, "ConnectServer", ".", namespace)
	if err != nil {
		return wrapConnect("connect to "+namespace, err)
	}
	defer services.Release()

	set, err := dispatchCall(services, "ExecQuery",
		"SELECT * FROM Win32_EncryptableVolume WHERE DriveLetter='"+drive+"'")
	if err != nil {
		return wrapConnect("query Win32_EncryptableVolume", err)
	}
	defer set.Release()
	count, err := uint32Property(set, "Count")
	if err != nil {
		return wrapConnect("count Win32_EncryptableVolume", err)
	}
	if count == 0 {
		return errNoVolume
	}
	vol, err := dispatchCall(set, "ItemIndex", 0)
	if err != nil {
		return wrap("read Win32_EncryptableVolume", err)
	}
	defer vol.Release()
	return fn(volumeCtx{services: services, vol: vol})
}

// dispatchCall calls a method that returns an object.
func dispatchCall(d *ole.IDispatch, name string, args ...any) (*ole.IDispatch, error) {
	v, err := oleutil.CallMethod(d, name, args...)
	if err != nil {
		return nil, err
	}
	out := v.ToIDispatch()
	if out == nil {
		_ = v.Clear()
		return nil, fmt.Errorf("%s returned no object", name)
	}
	return out, nil
}

func dispatchProperty(d *ole.IDispatch, name string) (*ole.IDispatch, error) {
	v, err := oleutil.GetProperty(d, name)
	if err != nil {
		return nil, err
	}
	out := v.ToIDispatch()
	if out == nil {
		_ = v.Clear()
		return nil, fmt.Errorf("%s is not an object", name)
	}
	return out, nil
}

func uint32Property(d *ole.IDispatch, name string) (uint32, error) {
	v, err := oleutil.GetProperty(d, name)
	if err != nil {
		return 0, err
	}
	defer func() { _ = v.Clear() }()
	switch n := v.Value().(type) {
	case int32:
		return uint32(n), nil
	case uint32:
		return n, nil
	case int64:
		return uint32(n), nil
	case uint64:
		return uint32(n), nil
	case int16:
		return uint32(n), nil
	case uint16:
		return uint32(n), nil
	case int8:
		return uint32(n), nil
	case uint8:
		return uint32(n), nil
	default:
		return 0, fmt.Errorf("%s: unexpected variant type %d", name, v.VT)
	}
}

func stringsProperty(d *ole.IDispatch, name string) ([]string, error) {
	v, err := oleutil.GetProperty(d, name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = v.Clear() }()
	if v.VT == ole.VT_NULL || v.VT == ole.VT_EMPTY {
		return nil, nil
	}
	arr := v.ToArray()
	if arr == nil {
		return nil, nil
	}
	// ToValueArray reads each element by its own VARTYPE: WMI returns CIM
	// arrays to scripting clients as arrays of VARIANTs, which ToStringArray
	// would misread as BSTRs.
	return stringsFromValues(arr.ToValueArray())
}

// execMethod runs a Win32_EncryptableVolume method through ExecMethod_, with
// its in-parameters set by name, and returns the out-parameters object after
// checking ReturnValue. The caller releases it.
func execMethod(c volumeCtx, method string, in map[string]int32) (*ole.IDispatch, error) {
	vol := c.vol
	args := []any{method}
	if len(in) > 0 {
		inst, err := inParameters(c.services, method, in)
		if err != nil {
			return nil, wrap(method+" in-parameters", err)
		}
		defer inst.Release()
		args = append(args, inst)
	}
	out, err := dispatchCall(vol, "ExecMethod_", args...)
	if err != nil {
		return nil, wrap(method, err)
	}
	rv, err := uint32Property(out, "ReturnValue")
	if err != nil {
		out.Release()
		return nil, wrap(method+" ReturnValue", err)
	}
	if err := checkReturn(method, rv); err != nil {
		out.Release()
		return nil, err
	}
	return out, nil
}

// inParameters builds a method's in-parameters from the class object's method
// definition, the documented SWbem pattern.
func inParameters(services *ole.IDispatch, method string, in map[string]int32) (*ole.IDispatch, error) {
	class, err := dispatchCall(services, "Get", "Win32_EncryptableVolume")
	if err != nil {
		return nil, err
	}
	defer class.Release()
	methods, err := dispatchProperty(class, "Methods_")
	if err != nil {
		return nil, err
	}
	defer methods.Release()
	m, err := dispatchCall(methods, "Item", method)
	if err != nil {
		return nil, err
	}
	defer m.Release()
	def, err := dispatchProperty(m, "InParameters")
	if err != nil {
		return nil, err
	}
	defer def.Release()
	inst, err := dispatchCall(def, "SpawnInstance_")
	if err != nil {
		return nil, err
	}
	for name, value := range in {
		if err := setProperty(inst, name, value); err != nil {
			inst.Release()
			return nil, err
		}
	}
	return inst, nil
}

func setProperty(obj *ole.IDispatch, name string, value int32) error {
	props, err := dispatchProperty(obj, "Properties_")
	if err != nil {
		return err
	}
	defer props.Release()
	prop, err := dispatchCall(props, "Item", name)
	if err != nil {
		return err
	}
	defer prop.Release()
	v, err := oleutil.PutProperty(prop, "Value", value)
	if err != nil {
		return err
	}
	_ = v.Clear()
	return nil
}

// methodUint32 runs a method without in-parameters and reads one out value.
func methodUint32(c volumeCtx, method, out string) (uint32, error) {
	res, err := execMethod(c, method, nil)
	if err != nil {
		return 0, err
	}
	defer res.Release()
	n, err := uint32Property(res, out)
	if err != nil {
		return 0, wrap(method+" "+out, err)
	}
	return n, nil
}

func (v *wmiVolume) Status(context.Context) (restartsuspend.Status, error) {
	var st restartsuspend.Status
	err := v.run(func(c volumeCtx) error {
		conversion, err := methodUint32(c, "GetConversionStatus", "ConversionStatus")
		if err != nil {
			return err
		}
		protection, err := methodUint32(c, "GetProtectionStatus", "ProtectionStatus")
		if err != nil {
			return err
		}
		var remaining uint32
		remainingKnown := true
		if conversion != conversionFullyDecrypted && protection == protectionOff {
			remaining, err = methodUint32(c, "GetSuspendCount", "SuspendCount")
			var me *methodError
			switch {
			case errors.As(err, &me):
				// A protection-off state with no counted suspension (a clear
				// key waiting for activation, an indefinite suspension):
				// someone else's, never a failed read.
				remainingKnown = false
			case err != nil:
				return err
			}
		}
		needsPIN := false
		for _, typ := range pinProtectorTypes {
			res, err := execMethod(c, "GetKeyProtectors", map[string]int32{"KeyProtectorType": int32(typ)})
			if err != nil {
				return err
			}
			ids, err := stringsProperty(res, "VolumeKeyProtectorID")
			res.Release()
			if err != nil {
				return wrap("GetKeyProtectors VolumeKeyProtectorID", err)
			}
			if len(ids) > 0 {
				needsPIN = true
				break
			}
		}
		st, err = statusFromCount(conversion, protection, remaining, remainingKnown, needsPIN)
		return err
	})
	if errors.Is(err, errNoVolume) {
		return restartsuspend.Status{Installed: true}, nil
	}
	if err != nil {
		var ce *comError
		if errors.As(err, &ce) && classifyAt(ce.stage, ce.codes, ce.Error()) == classNotInstalled {
			return restartsuspend.Status{Installed: false}, nil
		}
		return restartsuspend.Status{}, err
	}
	return st, nil
}

func (v *wmiVolume) Suspend(_ context.Context, count int) error {
	disableCount, err := suspendCountArg(count)
	if err != nil {
		return err
	}
	return v.run(func(c volumeCtx) error {
		res, err := execMethod(c, "DisableKeyProtectors", map[string]int32{"DisableCount": disableCount})
		if err != nil {
			return err
		}
		res.Release()
		return nil
	})
}

func (v *wmiVolume) Resume(context.Context) error {
	return v.run(func(c volumeCtx) error {
		res, err := execMethod(c, "EnableKeyProtectors", nil)
		if err != nil {
			return err
		}
		res.Release()
		return nil
	})
}
