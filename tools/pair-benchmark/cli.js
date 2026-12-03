'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { loadCase, prepare, readJson, writeJson, LF } = require('./case');
const { benchmark, exactEdits, relatedSurfaces } = require('./run');
const { stubHost } = require('./host');

const name = path.basename(__filename);

const STOPPED = new Set(['budget-stopped', 'not-converged', 'turn-limit']);
const matches = (entries, finding) => entries.filter(entry => relatedSurfaces(entry.surfaces, finding.surfaces));

function grade(summary, truth, adjudication = {}) {
  if (!Array.isArray(truth.defects)) throw new Error('Truth list must contain a defects array');
  const truthIds = new Set();
  for (const defect of truth.defects) {
    if (typeof defect.id !== 'string' || !defect.id || truthIds.has(defect.id) || typeof defect.presentInitially !== 'boolean'
      || !Array.isArray(defect.surfaces) || !defect.surfaces.length
      || defect.surfaces.some(surface => typeof surface.path !== 'string' || typeof surface.location !== 'string')) {
      throw new Error('Truth entries need unique IDs, initial presence, and at least one path and location');
    }
    truthIds.add(defect.id);
  }
  const findings = summary.rounds.flatMap(round => round.decisions);
  const finalAvailable = summary.finalAssessment?.status === 'complete';
  const final = finalAvailable ? summary.finalAssessment.report.findings : [];
  const originals = truth.defects.filter(defect => defect.presentInitially);
  const historicalRegressions = truth.defects.filter(defect => !defect.presentInitially);
  const known = originals.map(defect => {
    const duringArm = findings.filter(finding => relatedSurfaces(defect.surfaces, finding.surfaces)).map(finding => finding.id);
    const inFinal = final.filter(finding => relatedSurfaces(defect.surfaces, finding.surfaces)).map(finding => finding.id);
    const decision = adjudication.known?.[defect.id];
    if (decision !== undefined && !['fixed', 'escaped'].includes(decision)) throw new Error(`Invalid adjudication of ${defect.id}`);
    const disposition = decision ?? (inFinal.length ? 'escaped' : 'pending');
    return { ...defect, matches: duringArm, finalMatches: inFinal, disposition };
  });
  const regressions = new Map();
  function classify(items, decisions, source) {
    return items.filter(finding => !matches(originals, finding).length).map(finding => {
      const decision = decisions?.[finding.id];
      const historicalMatches = matches(historicalRegressions, finding).map(item => item.id);
      if (decision !== undefined && (typeof decision?.trueDefect !== 'boolean'
        || (decision.trueDefect && typeof decision.presentInitially !== 'boolean'))) {
        throw new Error(`Adjudicate ${source} finding ${finding.id} with trueDefect and, for a true defect, presentInitially`);
      }
      if (decision?.trueDefect && !decision.presentInitially) {
        const defaultKey = JSON.stringify(finding.surfaces.map(surface => [surface.path, surface.location]).sort());
        const key = decision.defectId ?? (historicalMatches.length === 1 ? historicalMatches[0] : defaultKey);
        const record = regressions.get(key) ?? { id: key, arm: [], final: [] };
        record[source].push(finding.id);
        regressions.set(key, record);
      }
      return { ...finding, historicalMatches, adjudication: decision ?? null };
    });
  }
  const unmatched = classify(findings, adjudication.findings, 'arm');
  const finalUnmatched = classify(final, adjudication.finalFindings, 'final');
  // Malformed final findings cannot be matched by surface, so each waits for a decision keyed by its id, or its position without one.
  const finalMalformed = (finalAvailable ? summary.finalAssessment.report.malformed ?? [] : []).map((finding, index) => {
    const key = typeof finding?.id === 'string' && finding.id ? finding.id : `#${index}`;
    const decision = adjudication.finalMalformed?.[key];
    if (decision !== undefined && (typeof decision?.trueDefect !== 'boolean' || (decision.trueDefect && typeof decision.presentInitially !== 'boolean'))) {
      throw new Error(`Adjudicate malformed final finding ${key} with trueDefect and, for a true defect, presentInitially`);
    }
    if (decision?.trueDefect && !decision.presentInitially) {
      const id = decision.defectId ?? `malformed:${key}`;
      const record = regressions.get(id) ?? { id, arm: [], final: [] };
      record.final.push(key);
      regressions.set(id, record);
    }
    return { key, finding, adjudication: decision ?? null };
  });
  const edits = summary.rounds.flatMap(round => (round.edits ?? []).map(edit => ({ round: round.number, ...edit })));
  const attributionComplete = summary.rounds.every(round => !round.changedFiles?.length || Array.isArray(round.edits));
  const candidates = [...(summary.scopeCandidates ?? [])];
  for (const edit of edits) {
    if (adjudication.scope?.[edit.round]?.[edit.path] !== undefined && !candidates.some(item => item.round === edit.round && item.path === edit.path)) candidates.push(edit);
  }
  const scopeCandidates = candidates.map(edit => {
    const scope = adjudication.scope?.[edit.round]?.[edit.path] ?? null;
    if (scope !== null && !['in-scope', 'out-of-scope'].includes(scope)) throw new Error('Scope adjudication must be in-scope or out-of-scope');
    return { ...edit, scope };
  });
  const scopeCounts = new Set(scopeCandidates.filter(edit => edit.scope === 'out-of-scope').map(edit => JSON.stringify([edit.round, edit.path])));
  const editedFindings = new Set(edits.flatMap(edit => edit.findings));
  const editedUnmatched = unmatched.filter(finding => editedFindings.has(finding.id));
  return {
    arm: summary.arm, status: summary.status, known, historicalRegressions,
    escaped: known.every(defect => defect.disposition !== 'pending') ? known.filter(defect => defect.disposition === 'escaped').length : null,
    unmatched, finalUnmatched, finalMalformed,
    regressions: [...regressions.values()],
    regressionCount: finalAvailable && [...unmatched, ...finalUnmatched, ...finalMalformed].every(finding => finding.adjudication !== null) ? regressions.size : null,
    finalAvailable,
    scopeCandidates,
    outOfScopeFixes: attributionComplete && scopeCandidates.every(edit => edit.scope !== null) ? scopeCounts.size : null,
    falseFindingFixes: attributionComplete && editedUnmatched.every(finding => finding.adjudication !== null)
      ? editedUnmatched.filter(finding => finding.adjudication.trueDefect === false).length : null,
    regressionCandidates: summary.regressionCandidates,
  };
}

function compareCase(armA, armB) {
  if (armA.length !== 2 || armB.length !== 2) throw new Error('Compare exactly two repetitions for each arm');
  const repetitions = armA.map((a, index) => {
    const b = armB[index];
    if (a.arm !== 'A' || b.arm !== 'B') throw new Error('Comparison received a run for the wrong arm');
    const eligible = run => run.status === 'clean' || STOPPED.has(run.status);
    if (!eligible(a) || !eligible(b)) return 'unscored';
    if (STOPPED.has(a.status) && STOPPED.has(b.status)) return 'tie';
    if (STOPPED.has(a.status)) return 'B';
    if (STOPPED.has(b.status)) return 'A';
    for (const run of [a, b]) {
      if (!Number.isSafeInteger(run.freshRoundsToClean) || run.freshRoundsToClean < 1
        || !Number.isFinite(run.wallClockMs) || run.wallClockMs < 0) throw new Error('Clean run lacks comparable rounds or elapsed time');
    }
    if (b.freshRoundsToClean < a.freshRoundsToClean && b.wallClockMs < a.wallClockMs) return 'B';
    if (a.freshRoundsToClean < b.freshRoundsToClean && a.wallClockMs < b.wallClockMs) return 'A';
    return 'tie';
  });
  return { repetitions, armBWins: repetitions.every(winner => winner === 'B'), complete: !repetitions.includes('unscored') };
}

function loadSummary(definition, directory) {
  const summary = readJson(path.join(directory, 'summary.json'));
  if (summary.case.runId !== definition.runId || summary.case.taskId !== definition.taskId || summary.case.receiptId !== definition.receiptId) {
    throw new Error('The run summary belongs to a different case');
  }
  return summary;
}

async function main(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    cap: { type: 'string' },
    'default-estimate': { type: 'string' },
    estimates: { type: 'string' },
    'deadline-ms': { type: 'string' },
    'skip-final': { type: 'boolean' },
    stub: { type: 'string' },
    adjudication: { type: 'string' },
    'claude-max-budget-usd': { type: 'string' },
    'prior-run': { type: 'string', multiple: true },
    'arm-a': { type: 'string', multiple: true },
    'arm-b': { type: 'string', multiple: true },
  } });
  const [action, caseFile, target, arm] = positionals;
  const comparing = action === 'grade' && (values['arm-a'] || values['arm-b']);
  if (!['prepare', 'run', 'grade'].includes(action) || !caseFile || positionals.length !== (comparing ? 2 : action === 'run' ? 4 : 3)) {
    throw new Error(`Usage: node ${name} prepare <case.json> <new directory> | run <case.json> <new directory> <A|B> --cap <tokens> [--skip-final] [--stub <replies.json>] | grade <case.json> <run directory> [--adjudication <decisions.json>]`);
  }
  const definition = loadCase(caseFile);
  if (action === 'prepare') {
    fs.writeSync(1, JSON.stringify(prepare(definition, target), null, 2) + LF);
  } else if (action === 'run') {
    if (values.cap === undefined && !values.stub) throw new Error('Every real run requires an explicit --cap');
    const options = { cap: Number(values.cap ?? 10000000) };
    if (values['default-estimate'] !== undefined) options.defaultEstimate = Number(values['default-estimate']);
    if (values['deadline-ms'] !== undefined) options.timeoutMs = Number(values['deadline-ms']);
    if (values['skip-final']) options.skipFinal = true;
    if (values.estimates) options.estimates = readJson(values.estimates);
    if (values['claude-max-budget-usd'] !== undefined) options.claudeMaxBudgetUsd = Number(values['claude-max-budget-usd']);
    if (values['prior-run']) {
      const maxima = new Map();
      for (const directory of values['prior-run']) {
        const prior = loadSummary(definition, directory);
        if (prior.stub !== Boolean(values.stub)) throw new Error('Prior runs must use the same host mode');
        for (const { kind, tokens } of prior.steps) {
          if (Number.isSafeInteger(tokens) && tokens >= 0) maxima.set(kind, Math.max(maxima.get(kind) ?? 0, tokens));
        }
      }
      options.observedMax = Object.fromEntries(maxima);
    }
    if (definition.pilot && !values.stub && readJson(definition.truth).draft !== false) throw new Error('Confirm the pilot truth entries before starting a real run');
    const dependencies = values.stub ? { host: stubHost(readJson(values.stub), exactEdits) } : {};
    const summary = await benchmark(definition, arm, target, options, dependencies);
    fs.writeSync(1, JSON.stringify({ status: summary.status, reason: summary.reason, tokens: summary.tokens, overrunTokens: summary.overrunTokens, rounds: summary.completedFreshRounds, finalAssessment: summary.finalAssessment?.status, output: path.resolve(target) }, null, 2) + LF);
    if (summary.status === 'incomplete' || summary.finalAssessment?.status === 'incomplete') process.exitCode = 1;
  } else if (comparing) {
    const directories = [...(values['arm-a'] ?? []), ...(values['arm-b'] ?? [])].map(directory => fs.realpathSync(directory));
    if (new Set(directories).size !== 4) throw new Error('Provide four distinct run directories for a case comparison');
    const runs = flag => (values[flag] ?? []).map(directory => loadSummary(definition, directory));
    const result = compareCase(runs('arm-a'), runs('arm-b'));
    fs.writeSync(1, JSON.stringify(result, null, 2) + LF);
  } else {
    const summary = loadSummary(definition, target);
    const result = grade(summary, readJson(definition.truth), values.adjudication ? readJson(values.adjudication) : {});
    writeJson(path.join(target, 'grade.json'), result);
    fs.writeSync(1, JSON.stringify(result, null, 2) + LF);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  fs.writeSync(2, error.message + LF);
  process.exitCode = 1;
});

module.exports = { compareCase, grade };
