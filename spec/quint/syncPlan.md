# Sync plan

## Story: Copy only from a plan of a clean target

As the operator, I want sync to plan first, skip a dirty target, and prune only when the plan asked, so that an apply cannot invent a deletion.

### A prune happens only after a copy

### A prune happens only when the applied plan asked for it

The model is [syncPlan.qnt](syncPlan.qnt). Checked with `quint run` and `quint verify` at 8 steps, seed 1.
