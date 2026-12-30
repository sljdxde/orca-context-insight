# Orca Context Insight

An Orca adaptation of [dsh-context](https://github.com/bowenliang123/dsh-context): a context
dashboard for the agent sessions you run in Orca. It estimates what is inside the context window,
how it grows request by request, and what entered it.

![Orca Context Insight](docs/context-insight-cover.png)

## Orca sessions

The macOS sidebar follows the active agent chat saved by Orca. It checks the active
workspace, group and tab every 1.5 seconds while visible, verifies the session mapping,
and clears the display when the selection cannot be resolved. It never substitutes a recent chat.

![Orca Context Insight dashboard](docs/context-insight-dashboard.png)

The latest reported usage and window are separate from the estimated mix of visible records.
Composition is charted as a ring. Tool usage is charted as aggregate input and output bars.
A time-ordered column chart represents every visible record; each column is scaled to the
largest record and exposes its category, timestamp, source size, tool call, estimate and
share on hover. Percentages use the applicable chart total as the denominator. Estimates
use four characters per token plus four per entry. Truncated tool results use recorded
bytes as a rough proxy. Provider pruning, hidden instructions, images and reasoning
retention can make these shares differ from the actual model input. Hover bars, columns
or ring segments for exact source readings or labeled estimates.

## Install

Requires Orca >= 1.4.259.

```sh
orca plugin install sljdxde/orca-context-insight
```

Orca asks for approval before enabling: the plugin runs a trusted worker that reads the active
session database on this Mac.

## Privacy

The trusted worker reads the active profile ID and tab mapping from Orca's local profile
state and opens agent-session-domain.db read-only. SQLite measures message text and tool
arguments locally. The panel receives session metadata, usage, categories, tool names,
session-local call numbers, sizes and timestamps. The reader does not send transcripts to
the panel, persist results or upload data. Orca internal schemas may change and saved focus
can lag behind the UI.

## Develop

```sh
npm ci
npm run typecheck
npm run test:coverage
orca plugin test .
node scripts/check-replica.mjs
orca plugin check .
orca plugin validate .
orca plugin dev watch .    # loads this folder into Orca and streams logs and reloads; Ctrl-C unloads it
```

`npm run test:coverage` uses c8 to enforce 100% line, function and branch coverage.

## License

Apache-2.0. Based on [dsh-context](https://github.com/bowenliang123/dsh-context) by bowenliang123;
this Orca port keeps the upstream estimation model and card layout but rewrites the host, worker and
panel for Orca's plugin API.
