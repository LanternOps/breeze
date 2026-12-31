package procident

import (
	"os/exec"
	"runtime"
	"testing"
)

func TestSelfIsAlive(t *testing.T) {
	self, err := Self()
	if err != nil {
		t.Fatal(err)
	}
	if self.CreatedMs == 0 {
		t.Fatalf("self = %+v; creation time unread", self)
	}
	if alive, err := Alive(self); err != nil || !alive {
		t.Fatalf("Alive(self) = %v, %v", alive, err)
	}
}

func TestExitedProcessIsGone(t *testing.T) {
	name, args := "sleep", []string{"0"}
	if runtime.GOOS == "windows" {
		name, args = "cmd", []string{"/c", "exit", "0"}
	}
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		t.Skipf("cannot start a child: %v", err)
	}
	ref, err := Of(int32(cmd.Process.Pid))
	if err != nil {
		t.Fatalf("Of(child) = %+v, %v", ref, err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	if alive, err := Alive(ref); err != nil || alive {
		t.Fatalf("Alive(exited child) = %v, %v", alive, err)
	}
}

// A reused id is a different process: the creation time tells them apart.
func TestReusedIDIsNotTheSameProcess(t *testing.T) {
	self, err := Self()
	if err != nil {
		t.Fatal(err)
	}
	other := self
	other.CreatedMs--
	if alive, err := Alive(other); err != nil || alive {
		t.Fatalf("Alive(same id, other creation time) = %v, %v", alive, err)
	}
}

func TestUnknownIDIsAnErrorThatReadsAlive(t *testing.T) {
	if alive, err := Alive(Ref{}); err == nil || !alive {
		t.Fatalf("Alive(zero) = %v, %v; an unanswerable check must read alive", alive, err)
	}
}

func TestUptimeIsPositive(t *testing.T) {
	if up, err := Uptime(); err != nil || up <= 0 {
		t.Fatalf("Uptime = %v, %v", up, err)
	}
}

func TestBootIDIsStable(t *testing.T) {
	if a, b := BootID(), BootID(); a != b {
		t.Fatalf("BootID changed within one boot: %q then %q", a, b)
	}
}
