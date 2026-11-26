// Planted bug: lock has lost its code check and step picks codes from 0 to 3, so a
// door can be locked with code 0. agentctl spec always must report codeKnown as violated.
module door {
  type Mode = Open | Closed | Locked(int)

  pure val MAX_OPENINGS: int = 3
  pure val CODES: Set[int] = Set(1, 2, 3)

  var mode: Mode
  var openings: int

  /// Openings left before the counter reaches its limit.
  pure def remaining(n: int): int = MAX_OPENINGS - n

  action init = all {
    mode' = Closed,
    openings' = 0,
  }

  action open = all {
    mode == Closed,
    remaining(openings) > 0,
    mode' = Open,
    openings' = openings + 1,
  }

  action close = all {
    mode == Open,
    mode' = Closed,
    openings' = openings,
  }

  action lock(code: int): bool = all {
    mode == Closed,
    mode' = Locked(code),
    openings' = openings,
  }

  action unlock(code: int): bool = all {
    match mode {
      | Locked(c) => c == code
      | _ => false
    },
    mode' = Closed,
    openings' = openings,
  }

  action step = any {
    open,
    close,
    nondet code = 0.to(3).oneOf()
    any { lock(code), unlock(code) },
  }

  invariant countBounded = openings >= 0 and openings <= MAX_OPENINGS

  val codeKnown = match mode {
    | Locked(c) => CODES.contains(c)
    | _ => true
  }

  observation limitReached = openings == MAX_OPENINGS

  val lockedOnce = match mode {
    | Locked(_) => true
    | _ => false
  }

  temporal openingsNeverDrop = always((next(openings) >= openings).orKeep(openings))

  temporal lockedLeadsToClosed = weakFair(step, (mode, openings)) implies leadsTo(lockedOnce, mode == Closed)

  pure def remainingNonNegative(n: int): bool = n <= MAX_OPENINGS implies remaining(n) >= 0
}
