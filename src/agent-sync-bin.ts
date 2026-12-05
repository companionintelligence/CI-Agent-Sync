#!/usr/bin/env node

// `agent-sync` is `agentctl` under its own name, except with no arguments: then it shows
// where the repository in this folder stands (`agentctl status`). cli.ts reads process.argv
// when it loads, so the command goes in first. `agentctl` alone still prints its usage.
export {};

if (process.argv.length <= 2) process.argv.push("status");
await import("./cli.ts");
