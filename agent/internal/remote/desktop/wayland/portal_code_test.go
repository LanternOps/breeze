package wayland

import (
	"errors"
	"reflect"
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

func TestWaylandBackend_PortalCancelIsShareStopped(t *testing.T) {
	err := errForPortalCode(1)
	if !errors.Is(err, desktop.ErrShareStopped) {
		t.Fatalf("cancel = %v, want ErrShareStopped", err)
	}
	if err := errForPortalCode(0); err != nil {
		t.Fatalf("success code = %v", err)
	}
	if err := errForPortalCode(2); err == nil || errors.Is(err, desktop.ErrShareStopped) {
		t.Fatalf("other code = %v, want a distinct error", err)
	}
}

func TestSizeFromValue(t *testing.T) {
	w, h, ok := sizeFromValue([]any{int32(1920), int32(1080)})
	if !ok || w != 1920 || h != 1080 {
		t.Fatalf("slice = %d,%d,%v", w, h, ok)
	}
	w, h, ok = sizeFromValue([2]int32{1280, 720})
	if !ok || w != 1280 || h != 720 {
		t.Fatalf("array = %d,%d,%v", w, h, ok)
	}
	type pair struct{ W, H int32 }
	w, h, ok = sizeFromValue(pair{800, 600})
	if !ok || w != 800 || h != 600 {
		t.Fatalf("struct = %d,%d,%v", w, h, ok)
	}
	if _, _, ok := sizeFromValue(nil); ok {
		t.Fatal("nil size was accepted")
	}
	if _, _, ok := sizeFromValue([]any{"wide", "tall"}); ok {
		t.Fatal("non-numeric size was accepted")
	}
	typ := reflect.StructOf([]reflect.StructField{
		{Name: "w", Type: reflect.TypeFor[int32](), PkgPath: "foreign"},
		{Name: "h", Type: reflect.TypeFor[int32](), PkgPath: "foreign"},
	})
	hidden := reflect.New(typ).Elem().Interface()
	if _, _, ok := sizeFromValue(hidden); ok {
		t.Fatal("unexported struct was accepted")
	}
}
