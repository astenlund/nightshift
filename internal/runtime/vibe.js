'use strict';

// Mistral Vibe's reviewer integration covers model entries, eligibility before reservation, isolation for each attempt,
// the effective configuration check, and the report and attribution rules that dispatch and import share.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual: sameValue } = require('node:util');
const { RunError, requireCondition } = require('./store');
const { resolveTrustedExecutable } = require('../filesystem-primitives');
const { createVibeHomeDirectory, isVibeHomeDirectory } = require('./copies');
const { compareVersions, parseModel } = require('./models');
const { ALLOWLISTED_KEYS, COMPARED_DEFAULTS, FIXED_SHAPE_KEYS, MODEL_ENTRY_ALLOWLISTED, MODEL_ENTRY_COMPARED, PER_ENTRY_KEYS, PROVIDER_DEFAULTS } = require('./vibe-config');

// The only version verified against the 3.2.1 configuration contract in vibe-config.js. A later version is admitted to the
// pre-launch check, whose refusal names the version gap.
const VERSION_FLOOR = Object.freeze([3, 2, 1]);
const AGENT = 'nightshift-reviewer';
// Headless Vibe refuses every tool call outside this list, whatever tools it advertises. bash is open for search: Vibe's command
// checker clears only read-only commands inside the working directory, and headless Vibe denies every command that asks for approval.
const TOOLS = Object.freeze(['read_file', 'bash']);
// This sorted list matches Vibe 3.2.1's POSIX read-only defaults, which added jq. It replaces the full default allowlist because that list
// includes Git readers and Vibe's checker misses outside paths in some Git comparisons. Vibe's bash_read_only_defaults_v1
// migration merges its read-only defaults for the shell it detects into the list once, which preserves this list where Vibe finds
// a bash, Git Bash or another bash.exe on PATH other than the WSL launcher; where it finds none and falls back to cmd.exe, the merge
// adds Windows commands and the configuration comparison refuses the candidate.
const READ_ONLY_COMMANDS = Object.freeze([
  'basename', 'cat', 'comm', 'cut', 'date', 'diff', 'dirname', 'du', 'file', 'find', 'fmt', 'fold', 'grep', 'head', 'join',
  'jq', 'less', 'ls', 'md5sum', 'more', 'nl', 'od', 'paste', 'pwd', 'readlink', 'sha1sum', 'sha256sum', 'shasum', 'sort', 'stat',
  'sum', 'tac', 'tail', 'tr', 'uname', 'uniq', 'wc', 'which',
]);
// The tools table the launcher writes. Clearing the bash tool's sensitive-file patterns lets a recursive grep run without approval;
// a Git-ignored file reaches the private copy only when the controller selects it as an artifact, which every host's reviewer reads.
const TOOL_SETTINGS = Object.freeze({ bash: Object.freeze({ allowlist: READ_ONLY_COMMANDS, sensitive_file_patterns: Object.freeze([]) }) });
// Vibe's output is held whole for parsing, so a runaway stream is cut off below the Windows job's own 32 MiB output capacity.
const OUTPUT_LIMIT = 24 * 1024 * 1024;
// The system variables a Windows process needs; every other variable of the controller stays out of the reviewer's environment.
const SYSTEM_VARIABLES = Object.freeze(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']);

// The Vibe identifiers the launcher can run, each with the models entry it writes for it: underlying name, provider, offered thinking
// levels, the offered level a low effort runs at, sampling and the figures Vibe reports cost and compaction by. An entry is added
// only when it offers high, the level every other effort runs at. The entry turns image support off, since Vibe otherwise takes it
// from its own table of known models, and Vibe records the entry's other compared fields at their defaults: no top_p, output or
// context limit and no requirement. Holding an entry does not admit a model; mistral-large-4 and deepseek-4-1 are in no
// admitted family and are run only by the seeded-defect suite's evaluation launcher. Vibe's model catalog lists no prices for
// deepseek-4-1, so its entry records 0. Vibe uses model prices for its cost display and its --max-price limit.
const MODELS = Object.freeze({
  'glm-5-3': Object.freeze({ name: 'zai-glm-5-3', provider: 'mistral', levels: Object.freeze(['low', 'high', 'max']), low: 'low', temperature: 1.0, input_price: 1.4, output_price: 4.4, auto_compact_threshold: 800000 }),
  'mistral-large-4': Object.freeze({ name: 'mistral-large-4', provider: 'mistral', levels: Object.freeze(['off', 'high']), low: 'off', temperature: 1.0, input_price: 1.36, output_price: 4.18, auto_compact_threshold: 800000 }),
  'deepseek-4-1': Object.freeze({ name: 'deepseek-v4-1-flash-1017', provider: 'mistral', levels: Object.freeze(['none', 'low', 'high', 'max']), low: 'none', temperature: 1.0, input_price: 0, output_price: 0, auto_compact_threshold: 800000 }),
});
const MODEL_ENTRY_DEFAULTS = Object.freeze({ top_p: null, max_output_tokens: null, supports_images: false, max_context_length: null, requires: null });

const ALIAS = 'glm';

function newestGlm() {
  const glm = Object.keys(MODELS).filter(model => parseModel('vibe', model)?.family === ALIAS);

  return glm.sort((left, right) => compareVersions(parseModel('vibe', left).version, parseModel('vibe', right).version)).at(-1);
}

// A Vibe candidate may name the alias glm, which stands for the newest GLM table entry, so no receipt ever records the alias.
function resolveAlias(host, model) {
  return host === 'vibe' && model === ALIAS ? newestGlm() : model;
}

// A requested low runs at the entry's level that sends no reasoning, and every other requested effort at high: GLM's high and max
// are the same on the wire, Mistral Large 4 offers no other level, and DeepSeek's low and max go unused.
function effortLevel(model, effort) {
  return effort === 'low' ? MODELS[model].low : 'high';
}

function executable(root) {
  return resolveTrustedExecutable({ root, basename: process.platform === 'win32' ? 'vibe.exe' : 'vibe' });
}

// The installed version as `vibe --version` prints it, or null when it cannot be run or read.
function readVersion(file) {
  try {
    const result = spawnSync(file, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    const match = result.status === 0 ? /^vibe (\d{1,4})\.(\d{1,4})\.(\d{1,4})\s*$/.exec(result.stdout) : null;

    return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
  } catch {
    // An executable that cannot be resolved or run has no readable version; the caller refuses it as unsupported.
    return null;
  }
}

function versionSupported(version) {
  return typeof version === 'string' && /^[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$/.test(version) && compareVersions(version.split('.').map(Number), VERSION_FLOOR) >= 0;
}

// A sentence naming the gap when a supported version is newer than the verified one, for a configuration refusal to carry, or ''.
function versionGap(version) {
  if (!versionSupported(version) || compareVersions(version.split('.').map(Number), VERSION_FLOOR) === 0) return '';

  return `; Vibe ${version} is newer than ${VERSION_FLOOR.join('.')}, the version this configuration contract was verified against`;
}

function tomlString(value) {
  return JSON.stringify(value);
}

function tomlList(values) {
  return `[${values.map(tomlString).join(', ')}]`;
}

// The isolation settings, which Vibe has accepted only from its configuration file, not from an agent file, since 3.1.5. The launcher writes
// them, with the tools table, to the attempt home's config.toml, the user layer, which nothing else reaches: the environment is
// allowlisted and the untrusted copy's project layer is ignored. strict_config makes Vibe refuse, before any model call, a setting
// it does not know.
const HOME_SETTINGS = Object.freeze({
  enable_telemetry: false,
  enable_mcp: false,
  enable_connectors: false,
  enable_subagents: false,
  enable_background_processes: false,
  include_commit_signature: false,
  include_project_context: false,
  enable_model_catalog: false,
  experimental_enable_registry_skills: false,
  strict_config: true,
});

function homeConfig() {
  const bash = Object.entries(TOOL_SETTINGS.bash).map(([key, values]) => `${key} = ${tomlList(values)}`);

  return [...Object.entries(HOME_SETTINGS).map(([key, value]) => `${key} = ${value}`), '', '[experiments]', 'enable = false', '', '[tools.bash]', ...bash, ''].join('\n');
}

// The reviewer agent file, which outranks Vibe's user, project and environment layers for what an agent may set: its model, prompt and tools.
function agentFile(model, level) {
  const entry = MODELS[model];
  return [
    'display_name = "Nightshift reviewer"',
    'description = "Read-only independent reviewer launched by Nightshift"',
    `system_prompt_id = ${tomlString(AGENT)}`,
    `active_model = ${tomlString(model)}`,
    `enabled_tools = ${tomlList(TOOLS)}`,
    '',
    `[models.${tomlString(model)}]`,
    `name = ${tomlString(entry.name)}`,
    `provider = ${tomlString(entry.provider)}`,
    `alias = ${tomlString(model)}`,
    `thinking = ${tomlString(level)}`,
    `thinking_levels = ${tomlList(entry.levels)}`,
    `temperature = ${entry.temperature.toFixed(1)}`,
    'supports_images = false',
    `input_price = ${entry.input_price}`,
    `output_price = ${entry.output_price}`,
    `auto_compact_threshold = ${entry.auto_compact_threshold}`,
    '',
  ].join('\n');
}

// Where Vibe keeps a session's store and the pinned plugin store a resume rebuilds the session's plugin environment from, under its home.
const SESSION_STORE = ['logs', 'session', 'unified'];
const PLUGIN_STORE = ['logs', 'session', 'plugins'];

// The Vibe home and empty user home inside an attempt's isolation directory, which createVibeHomeDirectory allocates.
const HOME = 'home';
const USER_HOME = 'user';

// Creates an attempt's launcher-owned Vibe home and empty user home in a short directory under the project root's run directory,
// since Vibe nests its pinned plugin store deeply under its home. Vibe reads every user-scope channel from its home, and the one
// it locates from the home directory, ~/.agents/skills, from USERPROFILE and HOME; the home holds only the launcher's config.toml, the
// agent file, the reviewer prompt and the empty trust file, which keeps the copy untrusted. A resumed attempt's home is seeded with the session it resumes: the predecessor attempt's exported session store copied under the
// session's id, and the predecessor home's plugin store, without which Vibe refuses to resume before any model call. An isolation
// that cannot be completed is removed where the filesystem allows, and its refusal keeps the original cause either way.
function createIsolation(root, model, level, systemText, seed = null) {
  let directory = null;
  try {
    directory = createVibeHomeDirectory(root);
    const home = path.join(directory, HOME);
    const userHome = path.join(directory, USER_HOME);
    fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(home, 'prompts'));
    fs.mkdirSync(userHome);
    fs.writeFileSync(path.join(home, 'config.toml'), homeConfig(), { flag: 'wx' });
    fs.writeFileSync(path.join(home, 'agents', `${AGENT}.toml`), agentFile(model, level), { flag: 'wx' });
    fs.writeFileSync(path.join(home, 'prompts', `${AGENT}.md`), systemText, { flag: 'wx' });
    fs.writeFileSync(path.join(home, 'trusted_folders.toml'), '', { flag: 'wx' });
    if (seed) {
      fs.cpSync(seed.session, path.join(home, ...SESSION_STORE, seed.sessionId), { recursive: true, errorOnExist: true, force: false });
      fs.cpSync(seed.plugins, path.join(home, ...PLUGIN_STORE), { recursive: true, errorOnExist: true, force: false });
    }

    return { directory, home, userHome };
  } catch (error) {
    if (directory !== null) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // A partial isolation the filesystem will not remove stays behind; the refusal below must still name the original cause.
      }
    }
    throw new RunError('vibe-isolation-unavailable', `The Vibe launcher could not create its isolation: ${error.message}`);
  }
}

// The Vibe home a receipt recorded, as an absolute path, when it names a home inside an isolation directory under the run
// directory, spelled exactly as the launcher records it (project-relative, in posix form, without '.', '..', empty or backslashed
// segments), or null. Only the shape is checked: like the recorded private copy, the record is trusted to name its own attempt's home.
function recordedHome(root, relative) {
  if (typeof relative !== 'string' || relative === '' || path.posix.basename(relative) !== HOME) return null;
  const canonical = fs.realpathSync.native(root);
  const home = path.join(canonical, ...relative.split('/'));
  const spelled = path.relative(canonical, home).split(path.sep).join('/');

  return spelled === relative && isVibeHomeDirectory(root, path.dirname(home)) ? home : null;
}

// The reviewer's environment, built from an allowlist rather than inherited, so no VIBE_* variable but the launcher's own and none of
// the unprefixed variables Vibe's settings classes read reach it. Windows variable names are matched without regard to case. Node's
// process spawning still adds the variables Windows requires, such as USERNAME and HOMEPATH, when they are absent; none of them is a
// Vibe settings name, and the home directory Vibe uses comes from USERPROFILE, which is the launcher's own.
function environment(base, isolation) {
  const pick = name => Object.keys(base).find(key => key.toUpperCase() === name);
  const env = {};
  for (const name of [...SYSTEM_VARIABLES, 'MISTRAL_API_KEY']) {
    const key = pick(name);
    if (key !== undefined && base[key] !== undefined) env[name] = base[key];
  }

  return { ...env, VIBE_HOME: isolation.home, USERPROFILE: isolation.userHome, HOME: isolation.userHome };
}

// Whether a Vibe candidate can run, checked before the dispatch reserves time or registers its worker: an identifier the table
// holds, a readable version at or above the floor, isolation the launcher can create and, when the caller supplies the pre-launch
// check (vibe-check.js, which the runtime's dispatch records), a passing check in that isolation. The check owns the isolation it
// is given. Returns the observed version and uncompared keys when eligible, or a refusal; a check that cannot show its process tree
// ended throws instead, so no other candidate starts.
async function candidateEligibility(candidate, root, dependencies = {}) {
  if (!Object.hasOwn(MODELS, candidate.model)) return { code: 'vibe-model-unknown', reason: `The Vibe launcher has no entry for ${candidate.model}` };
  let file;
  try {
    file = (dependencies.vibeExecutable ?? executable)(root);
  } catch (error) {
    return { code: 'vibe-version-unsupported', reason: `The Vibe executable could not be resolved: ${error.message}` };
  }
  const version = (dependencies.readVibeVersion ?? readVersion)(file);
  if (!versionSupported(version)) return { code: 'vibe-version-unsupported', reason: version === null ? 'The installed Vibe version could not be read' : `Vibe ${version} is below the supported floor ${VERSION_FLOOR.join('.')}` };
  const level = effortLevel(candidate.model, candidate.effort);
  let isolation;
  try {
    isolation = createIsolation(root, candidate.model, level, 'Eligibility check');
  } catch (error) {
    return { code: 'vibe-isolation-unavailable', reason: error.message };
  }
  if (dependencies.vibeCheck) return dependencies.vibeCheck({ candidate, file, version, level, isolation });
  try {
    fs.rmSync(isolation.directory, { recursive: true, force: true });
  } catch {
    // The isolation could be created, so the candidate is eligible; a throwaway the filesystem keeps stays like a retained isolation.
  }

  return { version };
}

// Drops ineligible Vibe candidates, keeping each with its reason. A request whose candidates are all ineligible fails with the first
// one's code before anything is reserved. Versions follow the filtered candidate positions for this dispatch only.
async function eligibleCandidates(candidates, root, dependencies = {}) {
  const eligible = [];
  const dropped = [];
  const versions = [];
  for (const candidate of candidates) {
    const observation = candidate.host === 'vibe' ? await candidateEligibility(candidate, root, dependencies) : null;
    if (observation?.code) dropped.push({ host: candidate.host, model: candidate.model, ...observation });
    else {
      eligible.push(candidate);
      versions.push(observation?.version ?? null);
    }
  }
  if (eligible.length === 0) throw new RunError(dropped[0].code, `No eligible reviewer candidate: ${dropped.map(item => `${item.model}: ${item.reason}`).join('; ')}`);

  return { eligible, dropped, versions };
}

// Vibe's JSON output is one array of entries, the whole conversation on a resumed session; the report is the text of the last
// assistant message after the last user message, so an earlier turn's report is never taken for this one.
function finalAssistantText(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const lastUser = list.findLastIndex(entry => entry?.type === 'message' && entry.role === 'user');
  const messages = list.slice(lastUser + 1).filter(entry => entry?.type === 'message' && entry.role === 'assistant');
  const content = messages.at(-1)?.content ?? [];

  return content.filter(part => part?.type === 'text').map(part => part.text).join('') || null;
}

// Vibe has no structured-output option, and models preface the report with prose, so the report is the message's last untagged or
// json fenced block, or else the span from its first opening brace to its last closing one. Every fence is matched whatever its
// language tag, so a block of code shown before the report cannot pair its closing fence with the report's opening one.
function reportText(message) {
  if (message === null) return null;
  const fenced = [...message.matchAll(/```([^\n`]*)\n([\s\S]*?)\n[ \t]*```/g)].filter(match => ['', 'json'].includes(match[1].trim().toLowerCase())).at(-1);
  if (fenced) return fenced[2];
  const first = message.indexOf('{');
  const last = message.lastIndexOf('}');

  return first >= 0 && last > first ? message.slice(first, last + 1) : message;
}

function reportFromEntries(entries) {
  return reportText(finalAssistantText(entries));
}

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // A missing or unreadable file yields nothing; the caller treats the attempt or receipt as unattributed.
    return null;
  }
}

// The export directory's attribution files: export.json and each generation's runtime state in the session journal.
function journalFiles(exportDirectory) {
  const generations = path.join(exportDirectory, 'session', 'generations');
  const states = fs.existsSync(generations) ? fs.readdirSync(generations).sort().map(generation => path.join(generations, generation, 'runtime-state.json')) : [];

  return { exportFile: path.join(exportDirectory, 'export.json'), states };
}

function walk(value, visit) {
  if (value === null || typeof value !== 'object') return;
  visit(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child, visit);
}

// The model calls the attempt's exported session journal records, in order: Vibe journals each completed call twice, as the action's
// result and as the input that carried it, under one action id, with the usage Mistral reported for the call. The export holds the
// journal from the generation the attempt started at, so a resumed attempt's journal is its own turn's. Returns the number of calls,
// their input and cached input totals, and the first call's input and cached input, or null when the journal is absent or empty.
function journalCalls(exportDirectory) {
  const journal = path.join(exportDirectory, 'session', 'journal');
  if (!fs.existsSync(journal)) return null;
  const calls = new Map();
  for (const name of fs.readdirSync(journal).filter(file => file.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(journal, name), 'utf8').split('\n')) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // A blank or partial line is not a record.
        continue;
      }
      walk(record, node => {
        const usage = node.type === 'completion_succeeded' && typeof node.action_id === 'string' ? node.result?.usage : null;
        if (usage && Number.isSafeInteger(usage.input_tokens) && !calls.has(node.action_id)) calls.set(node.action_id, { input: usage.input_tokens, cached: Number.isSafeInteger(usage.cached_input_tokens) ? usage.cached_input_tokens : 0 });
      });
    }
  }
  if (calls.size === 0) return null;
  const list = [...calls.values()];

  return { calls: list.length, input: list.reduce((sum, call) => sum + call.input, 0), cached: list.reduce((sum, call) => sum + call.cached, 0), firstInput: list[0].input, firstCached: list[0].cached };
}

// The one model every generation of the session ran, or null when the journal names none or several.
function journalModel(states) {
  const models = new Set(states.map(file => readJsonIfPresent(file)?.session_metadata?.active_model ?? null));

  return states.length > 0 && models.size === 1 ? [...models][0] : null;
}

// The keys whose effective value differs from what the launcher expects, and the keys a later Vibe version added that have no known
// default to compare with. The active model's entry and its provider's entry are compared; other catalog and provider entries are not.
// The pre-launch check and the check after each attempt both apply this 3.2.1 contract.
function configurationDifferences(config, model, level) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return { differing: ['config'], uncompared: [] };
  const entry = MODELS[model];
  const differing = [];
  const uncompared = [];
  const compareEntry = (prefix, actual, expected, allowlisted) => {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      differing.push(prefix);

      return;
    }
    for (const [key, value] of Object.entries(expected)) {
      if (!Object.hasOwn(actual, key) || !sameValue(actual[key], value)) differing.push(`${prefix}.${key}`);
    }
    uncompared.push(...Object.keys(actual).filter(key => !Object.hasOwn(expected, key) && !allowlisted.includes(key)).map(key => `${prefix}.${key}`));
  };
  for (const [key, value] of Object.entries(expectedConfiguration(model))) {
    if (FIXED_SHAPE_KEYS.includes(key)) compareEntry(key, config[key], value, []);
    else if (!Object.hasOwn(config, key) || !sameValue(config[key], value)) differing.push(key);
  }
  const expectedEntry = { name: entry.name, provider: entry.provider, alias: model, thinking: level, thinking_levels: entry.levels, temperature: entry.temperature, ...MODEL_ENTRY_DEFAULTS };
  for (const key of MODEL_ENTRY_COMPARED) requireCondition(Object.hasOwn(expectedEntry, key), 'vibe-model-unknown', `The launcher's entry for ${model} lacks ${key}`);
  compareEntry(`models.${model}`, config.models?.[model], expectedEntry, MODEL_ENTRY_ALLOWLISTED);
  const providers = Array.isArray(config.providers) ? config.providers.filter(item => item?.name === entry.provider) : [];
  if (providers.length === 1) compareEntry(`providers.${entry.provider}`, providers[0], PROVIDER_DEFAULTS[entry.provider], []);
  else differing.push(`providers.${entry.provider}`);
  const known = new Set([...Object.keys(COMPARED_DEFAULTS), ...ALLOWLISTED_KEYS, ...PER_ENTRY_KEYS]);
  uncompared.push(...Object.keys(config).filter(key => !known.has(key)));

  return { differing, uncompared: uncompared.sort() };
}

// The expected value of every compared key: the launcher's own value for each key it set, else Vibe's built-in default.
// The models and providers entries are compared per entry above.
function expectedConfiguration(model) {
  return {
    ...COMPARED_DEFAULTS,
    ...HOME_SETTINGS,
    active_model: model,
    system_prompt_id: AGENT,
    enabled_tools: [...TOOLS],
    experiments: { ...COMPARED_DEFAULTS.experiments, enable: false },
    tools: { ...COMPARED_DEFAULTS.tools, ...TOOL_SETTINGS },
  };
}

module.exports = {
  AGENT, ALIAS, HOME_SETTINGS, MODELS, OUTPUT_LIMIT, PLUGIN_STORE, SESSION_STORE, TOOL_SETTINGS, TOOLS, VERSION_FLOOR,
  agentFile, configurationDifferences, homeConfig, createIsolation, effortLevel, eligibleCandidates, environment, executable, expectedConfiguration,
  finalAssistantText, journalCalls, journalFiles, journalModel, newestGlm, readJsonIfPresent, readVersion, recordedHome, reportFromEntries, reportText, resolveAlias, versionGap, versionSupported,
};
