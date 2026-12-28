package sim

import (
	"testing"
	"time"
)

// #14534 item 3: the shipped agent resubmits a command result the server
// answered with RESULT_PROCESSING_FAILED (#7365, internal/websocket/
// result_resend.go). A simulator that only logs the frame leaves the row
// parked as result_processing_failed, which a lab run then counts as lost.

func TestResultProcessingFailedIsResubmittedAndThenAcked(t *testing.T) {
	f := newFakeAPI(t)
	f.setFailResults(1) // the first result is refused, the resubmission is acked
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "agent never opened its socket")
	if err := f.pushWS(id.AgentID, "c-resend"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, func() bool { return f.resultFrameCount("c-resend") >= 2 },
		"a result refused with RESULT_PROCESSING_FAILED was never resubmitted")
	time.Sleep(200 * ms) // the ack of the resubmission must end the schedule
	if got := f.resultFrameCount("c-resend"); got != 2 {
		t.Fatalf("result frames = %d, want 2 (one refused send, one acked resubmission)", got)
	}
}

func TestResultResubmissionStopsAfterThreeAttempts(t *testing.T) {
	f := newFakeAPI(t)
	f.setFailResults(-1) // every result is refused
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "agent never opened its socket")
	if err := f.pushWS(id.AgentID, "c-giveup"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, func() bool { return f.resultFrameCount("c-giveup") >= 4 },
		"the resubmissions never reached the shipped agent's cap")
	time.Sleep(300 * ms)
	if got := f.resultFrameCount("c-giveup"); got != 4 {
		t.Fatalf("result frames = %d, want 4 (the send plus resultResendMaxAttempts=3 resubmissions)", got)
	}
}

// An acked result is forgotten: a late error frame for it must not resend it
// (the shipped agent's "holds no live record" branch).
func TestAckedResultIsNotResubmitted(t *testing.T) {
	f := newFakeAPI(t)
	f.setFailResults(0)
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "agent never opened its socket")
	if err := f.pushWS(id.AgentID, "c-acked"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.resultFrameCount("c-acked") == 1 }, "no result frame")
	time.Sleep(100 * ms) // the ack has landed
	f.sendResultError(id.AgentID, "c-acked")
	time.Sleep(300 * ms)
	if got := f.resultFrameCount("c-acked"); got != 1 {
		t.Fatalf("result frames = %d, want 1: an acked result was resubmitted", got)
	}
}

// INVALID_MESSAGE is a definitive rejection: resending the same bytes would be
// rejected again, so the record is dropped and a later processing error finds
// nothing to resend.
func TestInvalidMessageDropsTheRecord(t *testing.T) {
	f := newFakeAPI(t)
	f.setFailCode(invalidMessageCode)
	f.setFailResults(1) // the first result is rejected as invalid, with no ack
	_, id, _, _ := runAgent(t, f, nil)
	eventually(t, 2*time.Second, func() bool { return f.socketFor(id.AgentID) }, "agent never opened its socket")
	if err := f.pushWS(id.AgentID, "c-invalid"); err != nil {
		t.Fatal(err)
	}
	eventually(t, 2*time.Second, func() bool { return f.resultFrameCount("c-invalid") == 1 }, "no result frame")
	time.Sleep(100 * ms) // the rejection has been handled
	f.sendResultError(id.AgentID, "c-invalid")
	time.Sleep(300 * ms)
	if got := f.resultFrameCount("c-invalid"); got != 1 {
		t.Fatalf("result frames = %d, want 1: a result rejected as INVALID_MESSAGE was resubmitted", got)
	}
}
