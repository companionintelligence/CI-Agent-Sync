# Sync plan

## Copy only from a plan of a clean target

As the operator, I want sync to plan first, skip a dirty target, and prune only when the plan asked, so that an apply cannot invent a deletion.

The [standalone Quint model](https://github.com/companionintelligence/CI-Agent-Sync/blob/main/spec/quint/syncPlan.qnt) checks two invariants.

- `pruneFollowsCopy` requires a copy before a prune.
- `pruneWasAsked` requires the applied plan to request any prune.

The `sync-plan-model` registry check runs 200 simulations with seed 1 and
verifies the model. Both checks use a bound of 8 steps.
