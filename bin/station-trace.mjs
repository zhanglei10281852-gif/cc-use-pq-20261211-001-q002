#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { scan, verify } from '../case/workflow.mjs';
import { lastCheckpoint } from '../case/checkpoints.mjs';
import { audit, explain, report } from '../case/views.mjs';
import { witnessCycle } from '../case/witness.mjs';
import { compare } from '../case/compare.mjs';
import { registerReview, reviewWitness, verifyReview } from '../case/timing-review.mjs';

const help = [
  'station-trace scan --capture <file> --calibration <file> --case <directory> [--limit <events>]',
  'station-trace verify --capture <file> --calibration <file> --case <directory>',
  'station-trace report --case <directory> [--generation <number>]',
  'station-trace explain --case <directory> --cycle <boot>:<cycle> [--generation <number>]',
  'station-trace witness --case <directory> --capture <file> --cycle <boot>:<cycle> [--generation <number>]',
  'station-trace compare --case <directory> --from <generation> --to <generation>',
  'station-trace audit --case <directory> [--offset <bytes>] [--limit <events>] [--generation <number>]',
  'station-trace review --case <directory> --timing <file>',
  'station-trace review-verify --case <directory> --capture <file> --calibration <file> --timing <file>',
  'station-trace review-witness --case <directory> --capture <file> --cycle <boot>:<cycle>'
].join('\n');

const actions = {
  scan: { required: ['case', 'capture', 'calibration'], optional: ['limit'] },
  verify: { required: ['case', 'capture', 'calibration'], optional: [] },
  report: { required: ['case'], optional: ['generation'] },
  explain: { required: ['case', 'cycle'], optional: ['generation'] },
  witness: { required: ['case', 'cycle', 'capture'], optional: ['generation'] },
  compare: { required: ['case', 'from', 'to'], optional: [] },
  audit: { required: ['case'], optional: ['offset', 'limit', 'generation'] },
  review: { required: ['case', 'timing'], optional: [] },
  'review-verify': { required: ['case', 'capture', 'calibration', 'timing'], optional: [] },
  'review-witness': { required: ['case', 'capture', 'cycle'], optional: [] }
};

function unsigned(value, option) {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('--' + option + ' must be an unsigned safe integer');
  }
  return Number(value);
}

function run(argv) {
  const [command, ...args] = argv;
  if (argv.length === 0 || (argv.length === 1 && command === '--help')) {
    process.stdout.write(help + '\n');
    return;
  }
  if (!Object.hasOwn(actions, command)) {
    throw new Error('unknown command ' + command + '. Use --help.');
  }
  const { required, optional } = actions[command];
  const options = Object.fromEntries([...required, ...optional].map(name => [name, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) {
    throw new Error('options may only be supplied once');
  }
  for (const field of required) {
    if (!values[field]) {
      throw new Error('missing --' + field);
    }
  }
  const casePath = values.case;
  const limit = values.limit === undefined ? undefined : unsigned(values.limit, 'limit');
  let output;
  let failed = false;
  if (command === 'scan' || command === 'verify') {
    const action = command === 'scan' ? scan : verify;
    output = action({ casePath, capturePath: values.capture, calibrationPath: values.calibration, limit });
  } else if (command === 'compare') {
    output = compare(casePath, unsigned(values.from, 'from'), unsigned(values.to, 'to'));
  } else if (command === 'review') {
    output = registerReview({ casePath, timingPath: values.timing, checkpoint: lastCheckpoint(casePath) });
  } else if (command === 'review-verify') {
    output = verifyReview({
      casePath,
      capturePath: values.capture,
      calibrationPath: values.calibration,
      timingPath: values.timing
    });
    failed = output.status !== 'verified';
  } else if (command === 'review-witness') {
    if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(values.cycle)) {
      throw new Error('--cycle must use the decimal boot:cycle key');
    }
    output = reviewWitness({
      casePath,
      capturePath: values.capture,
      key: values.cycle
    });
  } else {
    const generation = values.generation === undefined ? undefined : unsigned(values.generation, 'generation');
    const entry = lastCheckpoint(casePath, generation);
    if (command === 'report') {
      output = report(entry);
    } else if (command === 'explain' || command === 'witness') {
      if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(values.cycle)) {
        throw new Error('--cycle must use the decimal boot:cycle key');
      }
      output = command === 'witness'
        ? witnessCycle(entry, values.capture, values.cycle)
        : explain(entry, values.cycle);
    } else {
      const offset = values.offset === undefined ? 0 : unsigned(values.offset, 'offset');
      output = audit(entry, offset, limit ?? 100);
    }
  }
  process.stdout.write(JSON.stringify(output) + '\n');
  if (failed) {
    process.exitCode = 1;
  }
}

try {
  run(process.argv.slice(2));
} catch (err) {
  process.stderr.write('station-trace: ' + err.message + '\n');
  process.exitCode = 1;
}
