# DSH Context Insight

An Orca adaptation of [dsh-context](https://github.com/bowenliang123/dsh-context): a context
dashboard for the agent sessions you run in Orca. It estimates what is inside the context window,
how it grows request by request, and what entered it.

![Context panel](docs/panel.png)

## What it does

- Current composition: user prompts, injected content, tool results and tool definitions, stacked
  against the configured context window.
- Token donut with per-category slices and a per-entry strip of the whole ledger.
- Timeline: one stacked bar per request, with turn labels and per-request breakdowns on hover.
- Context browser: every recorded entry with a short preview and its estimated token count.
- Event feed: prompts, tool calls and agent status changes, with filters.
- Command `DSH Context: Refresh` and a `contextWindow` setting (default 128000).

Token figures are estimates using the upstream heuristic (4 characters per token plus block
overhead); Orca's plugin API does not expose provider token counts.

## Install

Requires Orca >= 1.4.259.

```sh
orca plugin install sljdxde/orca-dsh-context
```

Orca asks for approval before enabling: the plugin runs a worker and observes prompts, tool calls
and agent status.

## Privacy

Everything the plugin records stays in its own Orca storage: the kind of each entry, its character
count, estimated tokens, and a preview of at most 200 characters. It does not read conversation
transcripts or upload anything.

## Develop

```sh
orca plugin test .
node scripts/check-replica.mjs
orca plugin check .
orca plugin validate .
orca plugin dev watch .    # loads this folder into Orca and streams logs and reloads; Ctrl-C unloads it
```

## License

Apache-2.0. Based on [dsh-context](https://github.com/bowenliang123/dsh-context) by bowenliang123;
this Orca port keeps the upstream estimation model and card layout but rewrites the host, worker and
panel for Orca's plugin API.
