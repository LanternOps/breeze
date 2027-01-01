package sessionbroker

import "testing"

func TestConsoleAtLoginWindow(t *testing.T) {
	b := New("/tmp/test-console-login-window.sock", nil)
	if b.ConsoleAtLoginWindow() {
		t.Fatal("an unset console user must not read as the login window")
	}
	b.SetConsoleUser("loginwindow")
	if !b.ConsoleAtLoginWindow() {
		t.Fatal("console user loginwindow must read as the login window")
	}
	b.SetConsoleUser("alice")
	if b.ConsoleAtLoginWindow() {
		t.Fatal("a signed-in console user must not read as the login window")
	}
}

// #10360: SCDynamicStoreCopyConsoleUser keeps returning the signed-in user
// while the screen is locked, but the lock screen drops synthetic input just
// like the login window, so a locked console must read as the login window.
func TestConsoleAtLoginWindowWhenScreenLocked(t *testing.T) {
	b := New("/tmp/test-console-locked.sock", nil)
	b.SetConsoleUser("alice")
	b.SetConsoleLocked(true)
	if !b.ConsoleAtLoginWindow() {
		t.Fatal("a locked console must read as the login window")
	}
	b.SetConsoleLocked(false)
	if b.ConsoleAtLoginWindow() {
		t.Fatal("an unlocked signed-in console must not read as the login window")
	}
}
