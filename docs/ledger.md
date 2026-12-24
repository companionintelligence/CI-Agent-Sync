# Action ledger

`agentctl ledger` (scripts/action-ledger.rb) records intent and approval for
a mutation that another tool performs, such as a Fleet QA apps run. It never
performs the mutation itself. The fields and states are listed under
`action_ledger` in
[integrations/operator-contract.yaml](../integrations/operator-contract.yaml).

```sh
./bin/agentctl ledger plan --action fleet_qa_start --target 'fleet-qa:apps/full:nodes=core-a' --reason "release validation" --ttl 1800
./bin/agentctl ledger approve --id LEDGER_ID --confirm
./bin/agentctl ledger complete --id LEDGER_ID --result passed
./bin/agentctl ledger cancel --id LEDGER_ID
./bin/agentctl ledger list --json
```

A command that succeeds exits 0 and prints the record. A command the ledger
refuses exits 2 and says why on stderr.

## Rules

- `plan` writes a `pending` record whose window ends `--ttl` seconds later
  (default 1800).
- `approve` needs `--confirm` and a `pending` record. `complete` needs an
  `approved` record. Both need the window to be open. When approve or
  complete finds the window closed, it saves the record as `expired` and
  exits 2.
- A record that no command touches after its window closes keeps its status,
  so `list` can still show it as `approved`. A caller that requires an
  approval must check `expires_at` as well as `status`.
- `cancel` ends a `pending` or `approved` record.
- `completed`, `cancelled` and `expired` are terminal: nothing changes them.
- `--id` must have the form plan creates, `ledger-<yyyymmddThhmmssZ>-<8 hex
  digits>`. The ledger refuses a record file that resolves outside the ledger
  root, for example through a symbolic link, or whose `id` field is not the
  id of its file name; `list` skips such a file.
- Each command that writes holds an exclusive lock (`flock` on
  `.ledger.lock` in the ledger root) from the moment it loads a record until
  it has saved it, so two commands on one record cannot interleave.
- Each command reads the clock once, after it takes the lock.

## Time-to-live ceiling

`plan` refuses a `--ttl` above the ceiling. The default ceiling is 86400
seconds (one day). That default is a proposal for the owner to confirm or
change. `AGENT_CONFIGS_LEDGER_TTL_CEILING` sets another ceiling in seconds; it
must be a positive integer. The default TTL of 1800 seconds must fit under
the ceiling too, so with a lower ceiling pass `--ttl` explicitly.

## Environment

| Variable | Meaning |
|---|---|
| `AGENT_CONFIGS_LEDGER_ROOT` | Ledger directory. Default `local/action-ledger` in this checkout; an installed build (packaged or desktop app) uses `action-ledger` in the state folder, which it keeps private. |
| `AGENT_CONFIGS_LEDGER_TTL_CEILING` | Longest `--ttl` that plan accepts, in seconds. Default 86400. |
| `AGENT_CONFIGS_LEDGER_TEST_NOW` | Test only. Fixes the clock to this Unix time in seconds, so tests are deterministic. The ledger refuses it unless `AGENT_CONFIGS_LEDGER_ROOT` names a directory other than the default ledger, and refuses a time later than the real clock. Do not set it in normal use. |

## Running the checks

```sh
ruby scripts/test_action_ledger.rb
```

The tests cover the rules above: ids, record files and symbolic links, the
window and the time-to-live ceiling, the test clock and the lock. The two lock
tests depend on timing: one gives a command ten seconds to reach the lock, and
the concurrent cancels catch a missing lock only when the processes overlap.
`scripts/verify.sh` runs them. The tests need `lsof`, or `/proc` on Linux.
