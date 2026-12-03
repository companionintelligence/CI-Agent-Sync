---
name: why
description: >-
  Load when someone asks why the app does something, why a rule exists, or whether a behaviour is
  required; traces it to the story, rule, test and commit, or reports that nothing requires it.
---

# Why

Answer with evidence, in this order, and stop at the first link that is missing.

1. **Behaviour.** Reproduce it: the input, the state, the observed result.
2. **Rule.** Search the specs for the event or field: `grep -rn "<name>" spec/`. Quote the rule
   heading and its Quint, with the file path.
3. **Story.** The `## Story:` the rule sits under: who needs it and why.
4. **Test.** The test that cites the rule (`// spec/<area>/index.md, "<rule>"`). Run it.
5. **Sign-off.** Whether `spec/lock.json` accepts the current version: `agentctl spec review --repo .`.
6. **History.** `git log -S "<rule heading>" --oneline -- spec/` for when and why it changed.

## Answer format

```
Behaviour: <what happens>
Required by: spec/<file>, "<rule>" (story: "<story>")
Checked by: <test path> (passes | fails)
Signed off: yes | pending (<finding>)
Since: <commit> <subject>
```

If no rule requires the behaviour, say so plainly: "Nothing in the spec requires this." Then
offer the two honest options: write the rule (it is intended) or remove the behaviour (it is not).
Never invent a reason.
