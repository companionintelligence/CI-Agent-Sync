// A copy happens only from a plan of a clean target. A prune happens only
// when that plan asked for it.
module syncPlan {
  type Phase = Idle | Planned | Applied | Skipped
  var phase: Phase
  var dirty: bool
  var pruneAsked: bool
  var copied: bool
  var pruned: bool
  var appliedPrune: bool

  action init = all {
    phase' = Idle, dirty' = false, pruneAsked' = false, copied' = false, pruned' = false, appliedPrune' = false,
  }
  action markDirty(flag: bool): bool = all {
    phase' = phase, dirty' = flag, pruneAsked' = pruneAsked, copied' = copied, pruned' = pruned, appliedPrune' = appliedPrune,
  }
  action plan(prune: bool): bool = all {
    phase' = if (dirty) Skipped else Planned,
    dirty' = dirty, pruneAsked' = prune, copied' = copied, pruned' = pruned, appliedPrune' = appliedPrune,
  }
  action apply = all {
    phase == Planned,
    not(dirty),
    phase' = Applied,
    dirty' = dirty,
    pruneAsked' = pruneAsked,
    copied' = true,
    pruned' = pruneAsked,
    appliedPrune' = pruneAsked,
  }
  action step = any { markDirty(true), markDirty(false), plan(false), plan(true), apply }

  invariant pruneFollowsCopy = pruned implies copied
  invariant pruneWasAsked = pruned implies appliedPrune
}
