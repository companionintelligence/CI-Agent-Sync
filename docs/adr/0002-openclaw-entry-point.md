# ADR-0002: One OpenClaw entry point

Status: accepted

`bin/openclaw-runtime` is how the control plane runs OpenClaw, in both
`doctor` and conformance. It prefers the runtime shipped with the desktop app,
because an older npm install on PATH can reject the desktop config schema.
`doctor` warns when PATH holds more than one install.
