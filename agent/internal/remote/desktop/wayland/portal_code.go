package wayland

import (
	"fmt"
	"reflect"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// errForPortalCode maps a portal Request.Response code. Code 1 is the user
// dismissing the share dialog, which ends the session as a stopped share.
func errForPortalCode(code uint32) error {
	switch code {
	case 0:
		return nil
	case 1:
		return fmt.Errorf("user cancelled the portal dialog: %w", desktop.ErrShareStopped)
	default:
		return fmt.Errorf("portal response code %d", code)
	}
}

// sizeFromValue reads a portal stream "size" value (a pair of integers,
// width then height). The D-Bus binding surfaces that pair as a slice or a
// struct depending on the signature it decoded.
func sizeFromValue(v any) (int, int, bool) {
	if v == nil {
		return 0, 0, false
	}
	if items, ok := v.([]any); ok {
		return pairInts(items)
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Array, reflect.Slice:
		if rv.Len() < 2 {
			return 0, 0, false
		}
		w, ok1 := valueInt(rv.Index(0))
		h, ok2 := valueInt(rv.Index(1))
		if !ok1 || !ok2 {
			return 0, 0, false
		}
		return w, h, true
	case reflect.Struct:
		if rv.NumField() < 2 {
			return 0, 0, false
		}
		w, ok1 := valueInt(rv.Field(0))
		h, ok2 := valueInt(rv.Field(1))
		if !ok1 || !ok2 {
			return 0, 0, false
		}
		return w, h, true
	default:
		return 0, 0, false
	}
}

// valueInt reads an integer out of a reflected portal value. Unexported
// struct fields cannot be interfaced from this package and must fail the
// decode instead of panicking.
func valueInt(rv reflect.Value) (int, bool) {
	if !rv.IsValid() || !rv.CanInterface() {
		return 0, false
	}
	return asInt(rv.Interface())
}

func pairInts(items []any) (int, int, bool) {
	if len(items) < 2 {
		return 0, 0, false
	}
	w, ok1 := asInt(items[0])
	h, ok2 := asInt(items[1])
	if !ok1 || !ok2 {
		return 0, 0, false
	}
	return w, h, true
}

func asInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case int8:
		return int(n), true
	case int16:
		return int(n), true
	case int32:
		return int(n), true
	case int64:
		return int(n), true
	case uint:
		return int(n), true
	case uint8:
		return int(n), true
	case uint16:
		return int(n), true
	case uint32:
		return int(n), true
	case uint64:
		return int(n), true
	default:
		return 0, false
	}
}
