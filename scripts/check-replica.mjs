import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
const html = readFileSync(join(root, 'panel/index.html'), 'utf8')

const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

const panel = manifest.contributes?.panels?.[0]
check(panel?.entry === 'panel/index.html', 'panel entry must be panel/index.html')
check(panel?.ui === undefined, 'panel must not declare a components ui')
check(manifest.execution === 'trusted-worker', 'execution must be trusted-worker')
check(manifest.contributes?.commands?.length > 0, 'a refresh command must be contributed')
check(manifest.contributes?.events?.length > 0, 'agent.status.changed must be subscribed')
check(manifest.contributes?.hooks?.length > 0, 'prompt/tool hooks must be contributed')

for (const marker of [
  'lc-card',
  'lc-overview-num',
  'lc-stacked',
  'lc-stacked-seg',
  'lc-chip',
  'lc-donut',
  'lc-sl-row',
  'lc-tstrip-bar',
  'lc-tstrip-seg',
  'lc-chart',
  'lc-bar-stack',
  'lc-turn',
  'lc-timeline-flag',
  'chart-row',
  'event-canvas',
  'event-column'
]) {
  check(html.includes(marker), 'replica is missing ' + marker)
}

for (const animation of ['lc-donut-in', 'lc-stacked-in']) {
  check(html.includes(animation), 'replica is missing the ' + animation + ' animation')
}

for (const request of ['context.get', 'context.refresh']) {
  check(html.includes(request), 'replica never calls ' + request)
}

const ledger = readFileSync(join(root, 'src/ledger.ts'), 'utf8')
check(ledger.includes('CHARS_PER_TOKEN = 4'), 'ledger must keep the upstream 4-chars-per-token estimate')
check(ledger.includes('BLOCK_OVERHEAD'), 'ledger must keep the upstream block overhead')
const worker = readFileSync(join(root, 'src/worker.ts'), 'utf8')
for (const hook of ['agent.prompt.before', 'agent.tool.before', 'agent.tool.after']) {
  check(worker.includes(hook), 'worker does not observe ' + hook)
}

if (failures.length > 0) {
  for (const failure of failures) console.error('✖ ' + failure)
  process.exit(1)
}

console.log('✔ replica structure matches the context-insight overview layout')
