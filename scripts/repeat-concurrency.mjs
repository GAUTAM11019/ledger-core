import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vitest = fileURLToPath(
  new URL('../node_modules/vitest/vitest.mjs', import.meta.url),
);
for (let run = 1; run <= 5; run++) {
  process.stdout.write(`\nConcurrency suite: run ${run}/5\n`);
  const result = spawnSync(
    process.execPath,
    [vitest, 'run', 'tests/concurrency'],
    {
      cwd: root,
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
process.stdout.write('\nAll five concurrency runs passed.\n');
