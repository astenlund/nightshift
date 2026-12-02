'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { resolveTrustedExecutable } = require('../../internal/filesystem-primitives');
const { spawnWindowsJob } = require('../../internal/runtime/windows-job');
const { runVibe } = require('../../internal/runtime/hosts');
const { LF, writeJson } = require('./case');

const MODELS = Object.freeze({ codex: 'gpt-6.2-sol', claude: 'claude-opus-5-5', vibe: 'glm-5-3' });
const DEADLINE_MS = 15 * 60 * 1000;
const OUTPUT_LIMIT = 32 * 1024 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0;
function total(parts) {
  const sum = parts.reduce((sum, part) => sum + part, 0);
  return parts.every(count) && count(sum) ? sum : null;
}

function runProcess(executable, args, { cwd, input, timeoutMs = DEADLINE_MS }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'CLAUDECODE'));
  env.GIT_CEILING_DIRECTORIES = path.dirname(cwd);
  const options = { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  const windows = process.platform === 'win32';
  const launch = windows ? spawnWindowsJob : spawn;
  return new Promise(resolve => {
    const child = launch(executable, args, windows ? { ...options, protectedRoot: cwd, reclaimAfterMs: 2000 } : { ...options, detached: true });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let failure = null;
    function stop(message) {
      if (failure) return;
      failure = message;
      if (windows) child.kill();
      else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') failure += `; ${error.message}`; }
      }
    }
    const timer = setTimeout(() => stop('Process deadline exceeded'), timeoutMs);
    function capture(stream, append) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        bytes += Buffer.byteLength(chunk);
        if (bytes <= OUTPUT_LIMIT) append(chunk);
        else stop('Process output exceeded its limit');
      });
      stream.on('error', error => stop(error.message));
    }
    capture(child.stdout, chunk => { stdout += chunk; });
    capture(child.stderr, chunk => { stderr += chunk; });
    child.on('error', error => stop(error.message));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(error.message); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, error: failure, descendantsReclaimed: windows ? child.jobEmpty === true : null });
    });
    child.once('spawn', () => {
      try { child.stdin.end(input); }
      catch (error) { stop(error.message); }
    });
  });
}

function invocationDelta(threadTokens, resume, priorThreadTokens) {
  if (!resume) return threadTokens;
  return count(threadTokens) && count(priorThreadTokens) && threadTokens >= priorThreadTokens ? threadTokens - priorThreadTokens : null;
}

function claudeResult(stdout, resume, priorThreadTokens) {
  const data = JSON.parse(stdout);
  const usage = data.usage;
  const invocation = usage ? total([usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0]) : null;
  const models = Object.values(data.modelUsage ?? {});
  const threadTokens = models.length ? total(models.map(model => total([
    model.inputTokens ?? 0, model.outputTokens ?? 0, model.cacheReadInputTokens ?? 0, model.cacheCreationInputTokens ?? 0,
  ]))) : null;
  const delta = invocationDelta(threadTokens, resume, priorThreadTokens);
  const tokens = resume
    ? data.session_id === resume && count(invocation) && count(delta) && delta >= invocation ? delta : null
    : threadTokens ?? invocation;
  const output = data.structured_output ?? data.result;
  const reply = typeof output === 'string' ? output : JSON.stringify(output);
  return { reply, usage: usage ?? null, tokens, threadTokens, sessionId: data.session_id, failure: data.is_error === false && data.subtype === 'success' ? null : 'Claude reported an unsuccessful result' };
}

function codexResult(stdout, reply, resume, priorThreadTokens) {
  const events = stdout.split(LF).filter(line => line.trim()).map(line => JSON.parse(line));
  const usage = events.findLast(event => event.type === 'turn.completed')?.usage ?? null;
  const sessionId = events.find(event => event.type === 'thread.started')?.thread_id;
  const failure = events.find(event => {
    const message = String(event.message ?? event.error?.message ?? '');
    return ['turn.failed', 'error'].includes(event.type)
      || (event.type === 'warning' && /model|switch|rerout/i.test(message))
      || event.method === 'model/rerouted';
  });
  const threadTokens = usage ? total([usage.input_tokens, usage.output_tokens]) : null;
  const tokens = resume && sessionId !== resume ? null : invocationDelta(threadTokens, resume, priorThreadTokens);
  return { reply, usage, tokens, threadTokens, sessionId,
    failure: failure ? `Codex reported ${failure.type ?? failure.method}: ${failure.message ?? failure.error?.message ?? ''}` : null };
}

function command(step, sessionId) {
  const { family, cwd, schema, directory, resume, writable } = step;
  const model = MODELS[family];
  if (family === 'claude') {
    const tools = writable ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob';
    const args = ['-p', '--model', model, '--effort', 'high', '--output-format', 'json',
      '--restricted', '--safe-mode', '--strict-mcp-config', '--no-chrome', '--disable-slash-commands',
      '--tools', tools, '--allowedTools', tools, '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      resume ? '--resume' : '--session-id', sessionId];
    // The benchmark uses a dollar backstop because Claude's CLI does not accept a session token ceiling.
    const derivedUsd = count(step.tokenLimit) && step.tokenLimit > 0 ? step.tokenLimit / 10000 : Infinity;
    const maxBudgetUsd = Math.min(derivedUsd, step.claudeMaxBudgetUsd ?? Infinity);
    if (Number.isFinite(maxBudgetUsd)) args.push('--max-budget-usd', String(maxBudgetUsd));
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    return args;
  }
  const opts = resume ? ['resume', sessionId, '-c', 'sandbox_mode="read-only"'] : ['-s', 'read-only', '--skip-git-repo-check', '-C', cwd];
  const ceiling = path.dirname(cwd).split(path.sep).join('/');
  // Ignoring the user config also drops its Windows sandbox, without which a read-only session's shell commands are blocked by policy.
  const args = ['exec', ...opts, '-m', model, '-c', 'model_reasoning_effort="high"', '--ignore-user-config', '--ignore-rules',
    '-c', 'windows.sandbox="elevated"', '-c', 'features.codex_hooks=false', '-c', 'project_doc_max_bytes=0', '-c', `shell_environment_policy.set.GIT_CEILING_DIRECTORIES=${JSON.stringify(ceiling)}`,
    '--json', '-o', path.join(directory, 'native-reply.md')];
  if (schema) args.push('--output-schema', path.join(directory, 'schema.json'));
  return [...args, '-'];
}

function transcriptLocation(family, sessionId) {
  if (typeof sessionId !== 'string' || !/^[0-9a-f-]+$/i.test(sessionId)) return null;
  try {
    const home = os.homedir();
    if (family === 'claude') {
      const projects = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'projects');
      for (const project of fs.readdirSync(projects, { withFileTypes: true }).filter(item => item.isDirectory())) {
        const file = path.join(projects, project.name, sessionId + '.jsonl');
        if (fs.existsSync(file)) return file;
      }
    } else {
      const sessions = path.join(process.env.CODEX_HOME ?? path.join(home, '.codex'), 'sessions');
      function find(directory, levels) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const file = path.join(directory, entry.name);
          if (levels > 0 && entry.isDirectory()) {
            const found = find(file, levels - 1);
            if (found) return found;
          } else if (entry.isFile() && entry.name.endsWith(sessionId + '.jsonl')) return file;
        }
        return null;
      }
      return find(sessions, 3);
    }
  } catch {
    // The host may not persist readable transcripts for this account.
  }
  return null;
}

function cacheEvidence(family, file, offset) {
  const unknown = reason => ({ status: 'unverified', reason });
  if (!file) return unknown('The host transcript could not be located before resume.');
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const length = Math.min(OUTPUT_LIMIT, fs.fstatSync(fd).size - offset);
    if (length <= 0) return unknown('The host did not append transcript evidence.');
    const data = Buffer.alloc(length);
    const bytes = fs.readSync(fd, data, 0, length, offset);
    let sawUser = false;
    for (const line of data.subarray(0, bytes).toString('utf8').split(LF).slice(0, -1).filter(text => text.trim())) {
      const row = JSON.parse(line);
      const event = row.payload;
      if (family === 'claude') {
        if (row.type === 'user' && !row.isSidechain) sawUser = true;
        if (!sawUser || row.type !== 'assistant' || row.isSidechain || row.message?.model === '<synthetic>') continue;
      } else {
        if (row.type === 'event_msg' && event?.type === 'user_message') sawUser = true;
        if (!sawUser || row.type !== 'event_msg' || event?.type !== 'token_count') continue;
        if (!event.info?.last_token_usage) continue;
      }
      const usage = family === 'claude' ? row.message?.usage : event.info.last_token_usage;
      const cached = family === 'claude' ? usage?.cache_read_input_tokens : usage?.cached_input_tokens;
      const input = family === 'claude' && usage
        ? total([usage.input_tokens, cached, usage.cache_creation_input_tokens ?? 0]) : usage?.input_tokens;
      if (!count(cached) || !count(input) || !input || cached > input) return unknown('The first call lacks usable input token figures.');
      return { status: cached > input / 2 ? 'hit' : 'miss', cachedInputTokens: cached, inputTokens: input };
    }
  } catch (error) {
    return unknown(`Cannot read cache evidence: ${error.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return unknown('The host did not expose first-call usage for this resume.');
}

async function nativeHost(step, { launchVibe = runVibe, resolveExecutable = resolveTrustedExecutable, run = runProcess } = {}) {
  const { family, prompt, cwd, schema, directory, resume, timeoutMs } = step;
  if (family === 'vibe') {
    const artifacts = path.join(directory, 'native-vibe');
    // The launcher writes its prompt file into this folder without creating it.
    fs.mkdirSync(artifacts, { recursive: true });
    const model = MODELS.vibe;
    const result = await launchVibe({
      model, protectedRoot: path.resolve(__dirname, '../..'), cwd, systemFile: step.systemFile, prompt, schema, artifacts, timeoutMs, effort: 'high',
      commandPrefix: ['--max-tokens', String(step.tokenLimit)],
    });
    const reply = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
    const failure = result.status === 'complete' && result.attributionVerified && result.exit?.descendantsReclaimed !== false
      ? null : result.hostFailure ?? 'Vibe assessment did not finish with verified attribution and termination';
    writeJson(path.join(directory, 'native-result.json'), result);
    return { reply, usage: { calls: result.vibe?.calls ?? null }, tokens: result.tokens, sessionId: result.session, model, failure };
  }
  const sessionId = resume ?? (family === 'claude' ? randomUUID() : null);
  const transcript = resume ? transcriptLocation(family, resume) : null;
  const offset = transcript ? fs.statSync(transcript, { throwIfNoEntry: false })?.size : undefined;
  const binary = resolveExecutable({ root: cwd, basename: family + (process.platform === 'win32' ? '.exe' : '') });
  if (schema) writeJson(path.join(directory, 'schema.json'), schema);
  const args = command(step, sessionId);
  writeJson(path.join(directory, 'invocation.json'), { executable: binary, args, cwd, timeoutMs });
  const execution = await run(binary, args, { cwd, input: prompt, timeoutMs });
  fs.writeFileSync(path.join(directory, family === 'claude' ? 'native-result.json' : 'native-events.jsonl'), execution.stdout);
  fs.writeFileSync(path.join(directory, 'stderr.txt'), execution.stderr);
  let result;
  try {
    const file = path.join(directory, 'native-reply.md');
    result = family === 'claude' ? claudeResult(execution.stdout, resume, step.priorThreadTokens)
      : codexResult(execution.stdout, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, resume, step.priorThreadTokens);
  } catch (error) {
    result = { reply: null, usage: null, tokens: null, failure: `Unreadable native result: ${error.message}` };
  }
  const failure = execution.error ?? (execution.descendantsReclaimed === false ? 'Host process tree termination is unverified' : null)
    ?? result.failure ?? (execution.code !== 0 ? `Host exited with code ${execution.code}` : null)
    ?? (!result.sessionId || (sessionId && result.sessionId !== sessionId) ? 'Host session identity does not match' : null);
  return { ...result, failure, cache: resume ? cacheEvidence(family, offset === undefined ? null : transcript, offset) : null,
    model: MODELS[family], code: execution.code };
}

function stubHost(entries, applyEdits) {
  if (!Array.isArray(entries)) throw new Error('Stub replies must be an array');
  let index = 0;
  return async step => {
    const entry = entries[index++];
    if (!entry || entry.kind !== step.kind || (entry.family && entry.family !== step.family)) {
      throw new Error(`Stub step ${index} did not match ${step.kind}/${step.family}`);
    }
    if (entry.edits !== undefined) {
      if (!step.writable || !applyEdits || !Array.isArray(entry.edits)) throw new Error('Stub edits require a writable controller step');
      applyEdits(step.cwd, entry.edits);
    }
    let reply = typeof entry.reply === 'function' ? await entry.reply(step) : entry.reply;
    if (reply?.requestId === '$requestId') {
      const requestId = /^Request: ([0-9a-f-]+)/m.exec(step.prompt)?.[1];
      if (!requestId) throw new Error('Stub reply requests a request ID that the prompt lacks');
      reply = { ...reply, requestId };
    }
    const tokens = entry.tokens ?? 1;
    return { reply: typeof reply === 'string' ? reply : JSON.stringify(reply),
      sessionId: step.resume ?? `stub-${index}`, model: MODELS[step.family], tokens,
      threadTokens: (step.priorThreadTokens ?? 0) + tokens, usage: { stub: tokens } };
  };
}

function checkExecutable(project, check) {
  return path.isAbsolute(check.executable) ? check.executable : resolveTrustedExecutable({
    root: project, basename: check.executable + (process.platform === 'win32' && !check.executable.endsWith('.exe') ? '.exe' : ''),
  });
}

async function runCheck(project, check) {
  return runProcess(checkExecutable(project, check), check.args, { cwd: project, timeoutMs: check.timeoutMs ?? 120000 });
}

module.exports = { DEADLINE_MS, claudeResult, codexResult, cacheEvidence, command, nativeHost, runCheck, stubHost };
