#!/bin/sh
# The fake runtime for the template's `digest` agent node (#37), used with
# `--agent-bin digest=…`: the template's agent nodes each run on their own
# executor, and a test needs both of them offline.
if [ "$1" = "--version" ]; then echo "fake-agent 0.0.1"; exit 0; fi
printf '# digest\n\nfake agent product\n' > plan.md
if [ -n "$FAKE_PRODUCT_LOG" ]; then printf 'digest\n' >> "$FAKE_PRODUCT_LOG"; fi
node -e 'process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: "done" } }) + "\n")'
node -e 'const all = JSON.parse(process.env.FAKE_PRODUCTS || "{}"); const p = all.digest || { outputs: {} }; process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: JSON.stringify(p) } }) + "\n")'
