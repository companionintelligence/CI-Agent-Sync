---
name: make-it-secure
description: >-
  Load as the second pass of the hardening loop, before shipping anything that handles a request,
  a credential, personal data or a file path, or when asked for a security review.
---

# Make it secure

Work through the list; each item ends in a test, a rule or a short reason it does not apply.

## Who is asking

- Every event that names a sender takes it from authentication in the shell, never from the
  request body. Guards compare the authenticated sender (see `shell`).
- Local servers bind to loopback, check `Host` against their own names (DNS rebinding), refuse
  other origins (`Origin`, `Sec-Fetch-Site`), and need a JSON body plus a per-page token for writes.

## What comes in

- Decode at the boundary with a schema; reject unknown fields; cap body size and string length.
- Paths: resolve, then confirm they stay inside the root after following links. Never join user
  input onto a path without that check.
- No shell strings: pass argv arrays to child processes, with a timeout.

## What goes out

- `Secret*` values leave only through a `declassify*` function in the spec; logs, errors, URLs
  and metrics never carry them. Grep the diff for tokens, keys and emails before commit.
- Responses set `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, and
  `frame-ancestors 'none'` unless framing is the point.
- No third-party scripts, fonts or analytics. Outbound calls are listed and opt-in.

## Prove it

Add the attack as a test that must fail closed: foreign host, cross-origin POST, missing token,
oversized body, path with `..`, sender spoofed in the body. Run `privacy-review` next if the
change touches personal data.
