# Reconcile answer cases

One file per row of the answer table (command reconcile spec, §5.2) and per rule of §4.3, written
from the spec. The simulator's store model (`agent/tools/agentsim/sim/cmdstore_model.go`)
is held to them, and so are the agent's own store, answerer and intake
(`agent/internal/heartbeat/reconcile_cases_test.go`).

| Field | Meaning |
|---|---|
| `store` | What the agent's store holds before the request. `lineage` is oldest first; its last entry is the current session. `disownFails`: the store cannot write a `disowned` line |
| `request`, `answer` | The frames. Answers are in the order asked |
| `replays` | Ids whose stored result the agent sends again because of this request |
| `storeAfter` | Everything the store holds after the answer |
| `then` | Command frames that arrive after the answer, in order, and whether each one runs |
| `server` | Optional. What the server recorded about each id's deliveries (`session` null: the connection named none), and the ids whose `never_accepted` it believes under the four rules of §4.3. The agent cannot see any of it: its answer is the same either way |

A case that disagrees with the spec is a bug in the case. Do not change one to fit an implementation.
