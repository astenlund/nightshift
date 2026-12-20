'use strict';

// Runs one scenario against one build and prints its transcript as JSON. This process loads the modules of that build only, through
// the build's adapter, so the baseline runs as 3.3.58 shipped it.

const fs = require('node:fs');
const path = require('node:path');
const { normalize } = require('./normalize.cjs');

const ADAPTERS = { 3: './adapter-3.cjs', 4: './adapter-4.cjs' };

class SetupFailure extends Error {
  constructor(step, outcome) {
    super(`${step}: ${outcome.code ?? 'failed'}: ${outcome.message ?? ''}`);
    this.step = step;
    this.outcome = outcome;
  }
}

function releaseOf(build) {
  return JSON.parse(fs.readFileSync(path.join(build, '.claude-plugin/plugin.json'), 'utf8')).version;
}

function adapterFor(build) {
  const version = releaseOf(build);
  const file = ADAPTERS[version.split('.')[0]];
  if (!file) throw new Error(`No acceptance adapter handles release ${version}; add one under tests/acceptance/harness`);

  return require(file);
}

async function main() {
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const work = fs.realpathSync.native(input.work);
  const transcript = { build: input.buildName, scenario: input.name, steps: [], facts: {}, setupFailure: null };
  const scenarios = require(path.resolve(__dirname, '..', input.module));
  const api = adapterFor(input.build).create(input.build, path.join(work, input.name), input.options);
  const roots = [path.join(work, input.name), work, input.build];
  const stores = api.paths?.store ? [api.paths.store] : [];
  const release = releaseOf(input.build);
  const record = (label, outcome, fields) => {
    const entry = { step: label, ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }), ...(fields === undefined ? {} : { fields: normalize(fields, roots, release, stores) }) };
    transcript.steps.push(entry);

    return entry;
  };
  const context = {
    api,
    options: input.options ?? {},
    work: path.join(work, input.name),
    // A step whose outcome the transcript records, refused or not, for comparison or for a v4 assertion.
    async step(label, action, pick = () => undefined) {
      const outcome = await action();
      record(label, outcome, outcome.ok ? pick(outcome.value, outcome) : pick(null, outcome));

      return outcome;
    },
    // A step the scenario needs in order to reach what it tests: a refusal here is a broken fixture, never a finding. A quiet step,
    // such as a read for the current revision, enters the transcript only when it fails.
    async must(label, action, pick = () => undefined, { quiet = false } = {}) {
      const outcome = await action();
      if (!quiet || !outcome.ok) record(label, outcome, outcome.ok ? pick(outcome.value, outcome) : { message: outcome.message });
      if (!outcome.ok) throw new SetupFailure(label, outcome);

      return outcome.value;
    },
    // A value observed for a v4 assertion in the parent, kept beside the steps without normalization.
    fact(name, value) { transcript.facts[name] = value; },
    SetupFailure,
  };
  try {
    await scenarios[input.name](context);
  } catch (error) {
    transcript.setupFailure = error instanceof SetupFailure ? { step: error.step, code: error.outcome.code, message: error.outcome.message } : { step: transcript.steps.at(-1)?.step ?? null, code: error.code ?? null, message: error.stack ?? error.message };
  }
  process.stdout.write(JSON.stringify(transcript) + '\n');
}

main().catch(error => {
  process.stderr.write((error.stack ?? error.message) + '\n');
  process.exitCode = 1;
});
