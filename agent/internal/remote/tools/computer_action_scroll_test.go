package tools

import (
	"testing"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

type scrollRecorder struct {
	desktop.InputHandler
	deltas []int
}

func (r *scrollRecorder) SetDisplayOffset(int, int) {}
func (r *scrollRecorder) SendMouseScroll(_, _, delta int) error {
	r.deltas = append(r.deltas, delta)
	return nil
}

// computer_control documents scrollDelta as negative = up, positive = down
// (apps/api/src/services/aiToolsRemote.ts), the viewer's convention. The
// platform handlers own the direction, so the value must reach them unchanged
// on every OS: a sign flip here would invert it again (#15002).
func TestComputerActionScrollKeepsDeltaSign(t *testing.T) {
	prevInput, prevOrigin := newInputHandler, screenOrigin
	t.Cleanup(func() { newInputHandler, screenOrigin = prevInput, prevOrigin })
	screenOrigin = func(int) (int, int) { return 0, 0 }
	stubFrameSizes(t, fixedSize(1920, 1080), fixedSize(1920, 1080))

	for _, delta := range []int{3, -3} {
		rec := &scrollRecorder{}
		newInputHandler = func(string) desktop.InputHandler { return rec }
		res := ComputerAction(map[string]any{
			"action": "scroll", "x": 1, "y": 1, "scrollDelta": delta, "captureAfter": false,
		})
		if res.Status != "completed" {
			t.Fatalf("scroll %d: %+v", delta, res)
		}
		if len(rec.deltas) != 1 || rec.deltas[0] != delta {
			t.Errorf("scrollDelta %d reached the handler as %v", delta, rec.deltas)
		}
	}
}
