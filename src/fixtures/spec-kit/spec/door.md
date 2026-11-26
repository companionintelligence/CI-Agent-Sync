---
id: door
title: Door with a code lock and an opening counter
kind: state-machine
status: checked
gate: advisory
model: door.qnt
gen: [ts, effect, react]
covers: [gen/door.ts, gen/door.effect.ts, gen/door.react.ts]
docs: [docs/door.md]
target: KIT-DOOR-1
proof: true
owner: "@door-owner"
notes: A synthetic example. The counter never resets, so a door runs out of openings.
---

# Door

A door that a resident opens and closes, that can be locked with a code, and that
counts how often it was opened.

## Stories

- **S1** As a resident, I can open a closed door, and the counter goes up by one.
- **S2** As a resident, I can close an open door.
- **S3** As a resident, I can lock a closed door with one of the known codes, and
  unlock it again only with the same code.
- **S4** As the building manager, I know the door opens at most three times.

## Rules

- **always** `countBounded`: The counter stays between 0 and MAX_OPENINGS.
- **always** `codeKnown`: A locked door holds one of the known codes.
- **sometimes** `limitReached`: Some run uses up every opening.
- **sometimes** `lockedOnce`: Some run locks the door.
- **step** `openingsNeverDrop`: No step lowers the counter.
- **leadsTo** `lockedLeadsToClosed`: If steps keep happening, a locked door is closed again.
- **law** `remainingNonNegative`: Within the limit, the openings left are never negative.

## Notes

The lock checks the code in the event's guard, so the generated `lock` rejects an
unknown code at run time; the proof then covers every parameter value.
