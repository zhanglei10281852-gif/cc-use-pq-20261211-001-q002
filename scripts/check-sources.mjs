import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

function* sources(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      yield* sources(path);
    } else if (entry.name.endsWith('.mjs')) {
      yield path;
    }
  }
}

const folders = ['bin', 'case', 'optics', 'trace', 'wire', 'scripts', 'tests'];
let checked = 0;
for (const folder of folders) {
  for (const path of sources(folder)) {
    const child = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
    if (child.error || child.status !== 0) {
      throw new Error('syntax check failed for ' + path);
    }
    checked++;
  }
}
console.log('Checked ' + checked + ' JavaScript files');
