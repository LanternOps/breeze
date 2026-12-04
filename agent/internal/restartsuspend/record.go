package restartsuspend

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"time"
)

const (
	recordFile = "restart-suspend.json"
	outboxFile = "restart-suspend-events.json"

	statePending   = "pending"   // written before DisableKeyProtectors is called
	stateUnknown   = "unknown"   // the call or its verify read did not give a clear answer
	stateSuspended = "suspended" // confirmed: suspended with RebootCount remaining
)

// observation is the last consistent reading of the volume.
type observation struct {
	At        time.Time `json:"at"`
	BootSeq   uint64    `json:"bootSeq"`
	BootSeqOK bool      `json:"bootSeqOk"`
	Remaining int       `json:"remaining"`
}

// record is the ownership record of one suspension this agent made. It is
// written before the volume changes, so a crash at any point leaves something
// the check can reconcile.
type record struct {
	Operation   string      `json:"operation"`
	Owner       string      `json:"owner"`
	Source      string      `json:"source"`
	State       string      `json:"state"`
	SuspendedAt time.Time   `json:"suspendedAt"`
	BootSeq     uint64      `json:"bootSeq"`
	BootSeqOK   bool        `json:"bootSeqOk"`
	Issued      bool        `json:"issued"`
	OverdueAt   time.Time   `json:"overdueAt"`
	NewBootAt   time.Time   `json:"newBootAt,omitempty"` // first time a later boot was seen
	LastSeen    observation `json:"lastSeen"`
}

func (g *Guard) loadRecord() (record, bool, error) {
	b, err := g.deps.Store.ReadFile(recordFile)
	if errors.Is(err, fs.ErrNotExist) {
		return record{}, false, nil
	}
	if err != nil {
		return record{}, false, err
	}
	var r record
	if err := json.Unmarshal(b, &r); err != nil {
		return record{}, false, fmt.Errorf("restart suspend record is corrupt: %w", err)
	}
	if r.Operation == "" || r.SuspendedAt.IsZero() {
		return record{}, false, errors.New("restart suspend record is incomplete")
	}
	return r, true, nil
}

func (g *Guard) saveRecord(r record) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return g.deps.Store.WriteFile(recordFile, b)
}

func (g *Guard) removeRecord() error {
	err := g.deps.Store.Remove(recordFile)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}
