---
name: make-it-faster
description: >-
  Load as the third pass of the hardening loop, or when something is slow; measures before and
  after every change and keeps every spec stage green.
---

# Make it faster

Speed work is an experiment: a baseline, one change, a measurement, a decision.

1. **Name the cost.** What is slow, for whom, and the number that matters (p50/p95 latency, startup
   time, memory, bundle size, check duration).
2. **Baseline.** Measure three times on the same machine and note the spread. No baseline, no change.
3. **Find the cause.** Profile (`node --cpu-prof`, the browser performance panel) instead of guessing.
   Usual causes: repeated work in a loop, N+1 reads, sync I/O on a request path, re-rendering
   everything, unbounded caches.
4. **One change.** The smallest one that addresses the measured cause.
5. **Measure again** with the same method. Keep the change only if the gain is larger than the spread.
6. **Stay correct.** `agentctl spec check --repo .` and the tests must stay green; a cache needs a
   rule for when it is invalid, and a test for it.

## Do not

- Trade correctness, a guard or a privacy default for speed.
- Add a dependency for a micro-gain.
- Optimise code no measurement points at.

Report: metric, before, after, change, and what was tried and dropped.
