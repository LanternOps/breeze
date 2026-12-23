//go:build windows

package desktop

import (
	"fmt"
	"os"
	"runtime"
	"testing"
	"time"
)

// TestInputBlockLive switches the real local-input block on and off 20 times.
// It is for a person at a lab machine, as LocalSystem or an elevated
// administrator on the normal desktop:
//
//	set BREEZE_INPUT_BLOCK_LIVE=1
//	go test -count=1 -v -run TestInputBlockLive ./internal/remote/desktop/
//
// The block is lifted at the end, and after 30 seconds the process ends, which
// lifts it as well.
func TestInputBlockLive(t *testing.T) {
	if os.Getenv("BREEZE_INPUT_BLOCK_LIVE") != "1" {
		t.Skip("blocks the keyboard and mouse of this machine; set BREEZE_INPUT_BLOCK_LIVE=1 to run it")
	}
	limit := time.AfterFunc(30*time.Second, func() {
		fmt.Println("30 seconds are over, ending the process")
		os.Exit(3)
	})
	defer limit.Stop()

	const rounds, vkF24 = 20, 0x87
	mgr := GetInputBlockManager()
	handler := NewInputHandler("user_session")
	defer func() {
		_ = mgr.Release()
		fmt.Printf("end: blocked = %v\n", liveInputBlocked())
	}()

	arrives := func() bool {
		seen := false
		err := windowsInputThread.inject(func() error {
			sendKeybdInput(winKeyInput{VK: vkF24})
			time.Sleep(20 * time.Millisecond)
			r, _, _ := getAsyncKeyState.Call(vkF24)
			seen = r&0x8000 != 0
			sendKeybdInput(winKeyInput{VK: vkF24, Flags: KEYEVENTF_KEYUP})
			return nil
		})
		return err == nil && seen
	}
	for i := 1; i <= rounds; i++ {
		_, err := mgr.Engage()
		blocked, key := liveInputBlocked(), arrives()
		moveErr := handler.SendMouseMove(100+i, 100+i)
		fmt.Printf("round %2d on:  error = %v, blocked = %v, remote key arrived = %v, move error = %v\n", i, err, blocked, key, moveErr)
		if err != nil || !blocked || !key || moveErr != nil {
			t.Errorf("round %d: the block is not on, or remote input does not arrive", i)
		}
		time.Sleep(400 * time.Millisecond)

		err = mgr.Release()
		blocked, key = liveInputBlocked(), arrives()
		fmt.Printf("round %2d off: error = %v, blocked = %v, remote key arrived = %v\n", i, err, blocked, key)
		if err != nil || blocked || !key {
			t.Errorf("round %d: the release is not confirmed", i)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// liveInputBlocked asks from a thread of its own, which can block only when
// nothing is blocked.
func liveInputBlocked() bool {
	answer := make(chan bool)
	go func() {
		runtime.LockOSThread() // never unlocked: the thread ends here
		if ret, _, _ := procBlockInput.Call(1); ret == 0 {
			answer <- true
			return
		}
		procBlockInput.Call(0)
		answer <- false
	}()
	return <-answer
}
