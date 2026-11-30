// A small job board: the spec kit's profile-coverage fixture. It uses sets, maps,
// records, tuples, sum types with and without payloads, val bindings and match.
module jobs {
  type Status = Idle | Busy | Done
  type Shape = Dot | Circle(int) | Box({ w: int, h: int })
  type Job = { id: int, owner: str, status: Status }

  pure val IDS: Set[int] = 1.to(3)
  pure val OWNERS: Set[str] = Set("ann", "bob")
  pure val LIMITS: str -> int = Map("ann" -> 2, "bob" -> 1)
  pure def double(x: int): int = x * 2
  pure def doubleIsSum(x: int): bool = double(x) == x + x

  var jobs: int -> Job
  var done: Set[int]
  var shape: Shape
  var last: (int, str)
  var flag: bool

  def jobOf(id: int): Job = jobs.get(id)
  val busyCount = jobs.keys().filter(i => jobs.get(i).status == Busy).size()
  def ownedBy(who: str): Set[int] = jobs.keys().filter(i => jobs.get(i).owner == who)

  action init = all {
    jobs' = IDS.mapBy(i => { id: i, owner: "ann", status: Idle }),
    done' = Set(),
    shape' = Dot,
    last' = (0, ""),
    flag' = false,
  }

  /// Start an idle job for an owner who is under their limit.
  action start(id: int, who: str): bool = all {
    jobs.keys().contains(id),
    jobOf(id).status == Idle,
    ownedBy(who).filter(i => jobs.get(i).status == Busy).size() < LIMITS.get(who),
    not(flag) or who == "bob",
    val j = jobOf(id)
    jobs' = jobs.set(id, { ...j, status: Busy, owner: who }),
    done' = done,
    shape' = if (id > 1) Circle(id) else Box({ w: id, h: 2 }),
    last' = (id, who),
    flag' = (flag iff true),
  }

  action finish(id: int): bool = all {
    id.in(jobs.keys()),
    jobs.get(id).status == Busy,
    jobs' = jobs.put(id, jobs.get(id).with("status", Done)),
    done' = done.union(Set(id)).exclude(Set(0)).intersect(IDS),
    shape' = match shape {
      | Circle(r) => Circle(r + 1)
      | Box(b) => Box({ w: b.w, h: b.h + last._1 })
      | _ => Dot
    },
    last' = (last._1 % 2, last._2),
    flag' = (done.exists(d => d > 2) implies done.forall(d => d >= 1)),
  }

  action reset(id: int): bool = all {
    done.contains(id),
    jobs' = jobs.setBy(id, j => { ...j, status: Idle }),
    done' = done.exclude(Set(id)),
    shape' = shape,
    last' = last,
    flag' = (done.map(d => d * 2).size() >= 0 and Set(1, 2) != done),
  }

  action step = any {
    nondet id = IDS.oneOf()
    nondet who = OWNERS.oneOf()
    start(id, who),
    nondet id2 = jobs.keys().oneOf()
    finish(id2),
    nondet id3 = IDS.oneOf()
    reset(id3),
  }

  invariant doneAreKnown = done.forall(d => IDS.contains(d))
  val busyWithinLimits = OWNERS.forall(who => ownedBy(who).filter(i => jobs.get(i).status == Busy).size() <= LIMITS.get(who))
  observation someDone = done.size() > 0
  val boxGrew = match shape { | Box(b) => b.h > 2 | _ => false }
  temporal doneOnlyByFinishOrReset = always((done.subseteq(next(done)) or next(done).subseteq(done)).orKeep(done))
}
