#!/bin/sh
# A fake "agent runtime" CLI for a `--runtime` stage (#37). It speaks opencode's
# `--format json` dialect (one text event per line), writes plan.md in its own
# directory, and ends its reply with ONE product line carrying the structured
# outputs (and memory_writes) handed in through the environment. No model, no
# network: the flow around an agent node is tested offline.
#   FAKE_PRODUCTS      JSON map stage -> product, e.g. {"analyze":{"outputs":{...}}}
#   FAKE_PRODUCT_MODE=none   no product line at all (the output contract must refuse)
#   FAKE_PRODUCT_LOG   each call appends its stage name to this file
if [ "$1" = "--version" ]; then echo "fake-agent 0.0.1"; exit 0; fi
printf '# %s\n\nfake agent product\n' "${FORGE_RUNTIME_STAGE:-stage}" > plan.md
if [ -n "$FAKE_PRODUCT_LOG" ]; then printf '%s\n' "${FORGE_RUNTIME_STAGE:-stage}" >> "$FAKE_PRODUCT_LOG"; fi
if [ "${FAKE_PRODUCT_MODE:-line}" = "none" ]; then
  node -e 'process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "done (no structured product)" } }) + "\n")'
  exit 0
fi
node -e 'process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "done" } }) + "\n")'
node -e 'const stage = process.env.FORGE_RUNTIME_STAGE; const all = JSON.parse(process.env.FAKE_PRODUCTS || "{}"); const p = all[stage] || { outputs: {} }; process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: JSON.stringify(p) } }) + "\n")'
