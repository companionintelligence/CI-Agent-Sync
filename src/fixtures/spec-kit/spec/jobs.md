---
id: jobs
title: Job board with owners, limits and a finished set
kind: state-machine
status: draft
model: jobs.qnt
gen: [ts, effect, react]
covers: [gen/jobs.ts]
proof: false
notes: The profile-coverage fixture of the spec kit. The rules are real, the domain is a toy.
---

# Jobs

## Stories

- **J1** As an owner under my limit, I can start an idle job.
- **J2** As anyone, I can finish a busy job, and it joins the finished set.
- **J3** As anyone, I can reset a finished job to idle.

## Rules

- **always** `doneAreKnown`: Only known job ids are finished.
- **always** `busyWithinLimits`: No owner runs more jobs than their limit.
- **sometimes** `someDone`: Some run finishes a job.
- **sometimes** `boxGrew`: Some run grows a box.
- **step** `doneOnlyByFinishOrReset`: Each step only adds to the finished set or only removes from it.
- **law** `doubleIsSum`: Doubling is adding a number to itself.
