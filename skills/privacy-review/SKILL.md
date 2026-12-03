---
name: privacy-review
description: >-
  Load before shipping a change that stores, sends, logs or displays personal data, adds a
  network call or dependency, or changes a default; checks it against the privacy-first defaults.
---

# Privacy review

Companion Intelligence apps are private by default: data stays on the person's own devices
unless they choose otherwise. Review the change against each default and record the outcome.

## Defaults

| Default | Check |
|---|---|
| Local first | Data is stored on the person's machine or their own Hub; a remote copy is opt-in. |
| Loopback | Local servers bind to 127.0.0.1 and refuse other hosts and origins. |
| No telemetry | No analytics, crash reporters or usage pings; tool telemetry is turned off (`DISABLE_TELEMETRY=1`, Storybook and Turbo opt-outs). |
| No third parties in the page | No CDN scripts, fonts, pixels or embeds. |
| Least data | Only fields a story needs are stored; retention is stated. |
| Secrets stay secret | Spec `Secret*` types leave only through `declassify*`; no secrets in URLs, logs, errors or screenshots. Credentials come from 1Password references, never files in Git. |
| Clear consent | Any outbound call is named in the UI and can be refused. |

## How

1. List every new field, file, log line, request and dependency in the diff.
2. For each, name the story that needs it, where it is stored, who can read it, and how long it lives.
3. Grep the diff for URLs, `fetch(`, `http`, `console.log`, and dependency changes.
4. Add a test for each boundary that must fail closed.

## Report

```
Data: <field> -> <where> -> <who reads> -> <retention>
Network: <host> -> <why> -> <opt-in?>
Verdict: ok | changes needed (<list>)
```
