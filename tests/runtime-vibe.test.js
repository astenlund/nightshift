'use strict';

const { fixtureContinuation } = require('./fixtures/continuation');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { DIMENSIONS, obligationBrief, reviewGate, transition } = require('../internal/runtime/lifecycle');
const { RunStore } = require('../internal/runtime/store');
const { hash } = require('../internal/runtime/evidence');
const { validateRequest } = require('../internal/runtime/review');
const { readReceipt } = require('../internal/runtime/review-receipt');
const { finalAssistantText, reportFromEntries, reportText } = require('../internal/runtime/vibe-report');
const { runVibe } = require('../internal/runtime/hosts');
const processes = require('../internal/releases/processes');
const { ownTokens } = require('../tools/fortnight');
const { closureRoute } = require('../internal/runtime/continuation');
const { OPERATION_EXIT_MARGIN_MS, requireDispatchFits } = require('../internal/runtime/limits');
const vibe = require('../internal/runtime/vibe');
const { FIXED_SHAPE_KEYS, PROVIDER_DEFAULTS } = require('../internal/runtime/vibe-config');
const { fixtureControllerClaim, executeWithFixtureController } = require('./fixtures/controller-claim');

const actor = { host: 'claude', session: 'controller' };
const GLM = { host: 'vibe', model: 'glm-5-3', effort: 'high' };
const SOL = { host: 'codex', model: 'gpt-6-sol', effort: 'high' };
const OPUS = { host: 'claude', model: 'claude-opus-5-5', effort: 'high' };
const FAKE_VIBE = path.join(__dirname, 'fixtures/fake-vibe.cjs');

function scratch(t, name) {
  const parent = path.resolve(__dirname, '../.tmp/vibe-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, `${name}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The effective configuration a clean isolated run records: every compared key at its expected value, the active model's and its
// provider's entries as the launcher writes them, and allowlisted keys at their defaults.
function cleanConfig(model = 'glm-5-3', level = 'high') {
  const entry = vibe.MODELS[model];
  return {
    ...structuredClone(vibe.expectedConfiguration(model)), enable_update_checks: true, log_level: null, theme: 'auto',
    models: {
      'mistral-medium-3.5': { name: 'mistral-vibe-cli-latest', provider: 'mistral', alias: 'mistral-medium-3.5', thinking: 'high', thinking_levels: ['off', 'high'] },
      [model]: { name: entry.name, provider: entry.provider, alias: model, display_name: null, temperature: entry.temperature, top_p: null, max_output_tokens: null, input_price: entry.input_price, output_price: entry.output_price, cached_input_price: null, thinking: level, thinking_levels: [...entry.levels], supports_images: false, max_context_length: null, auto_compact_threshold: entry.auto_compact_threshold, requires: null },
    },
    providers: [{ ...PROVIDER_DEFAULTS.mistral }, { name: 'llamacpp', api_base: 'http://127.0.0.1:8080/v1' }],
  };
}

const REPORT = { requestId: 'r', status: 'complete', coverage: [], findings: [], probes: [], summary: 'Fixture', toolFailure: '', closures: [], positions: [] };

// Runs the real launcher against the fake Vibe executable, with an inherited environment carrying variables the reviewer must not see.
async function launch(t, { control = {}, effort = 'high', model = 'glm-5-3', installed = '3.2.1', preflight, session, resume, rootless = false } = {}) {
  const root = scratch(t, 'launch');
  const cwd = path.join(root, 'copy');
  const artifacts = path.join(root, 'attempt');
  fs.mkdirSync(cwd);
  fs.mkdirSync(artifacts);
  const systemFile = path.join(root, 'system.md');
  fs.writeFileSync(systemFile, 'You are an independent read-only engineering assessor.');
  fs.writeFileSync(path.join(artifacts, 'control.json'), JSON.stringify({ model, config: Object.hasOwn(vibe.MODELS, model) ? cleanConfig(model, vibe.effortLevel(model, effort)) : {}, report: REPORT, ...control }));
  const env = { ...process.env, VIBE_ACTIVE_MODEL: 'mistral-medium-3.5', VIBE_HOME: path.join(root, 'user-vibe'), ENABLE: 'true', SAVE_DIR: path.join(root, 'elsewhere'), MISTRAL_API_KEY: 'fixture-key' };
  const options = { host: 'vibe', model, effort, cwd, protectedRoot: rootless ? undefined : root, artifacts, systemFile, prompt: 'Fixture assessment', schema: { type: 'object' }, timeoutMs: 30000, executable: process.execPath, commandPrefix: [FAKE_VIBE], directProcess: true, readVibeVersion: () => installed, vibePreflight: preflight, env, session, vibeResume: resume };
  let result = null;
  let error = null;
  try { result = await runVibe(options); } catch (caught) { error = caught; }
  const invocationFile = path.join(artifacts, 'invocation.json');
  return { root, cwd, artifacts, result, error, invocation: fs.existsSync(invocationFile) ? JSON.parse(fs.readFileSync(invocationFile, 'utf8')) : null };
}

test('the Vibe launcher runs headless and untrusted under its own home, agent and allowlisted environment', async t => {
  // Arrange and Act
  const { root, cwd, artifacts, result, invocation } = await launch(t);

  // Assert
  assert.equal(result.status, 'complete');
  assert.deepEqual([result.host, result.model, result.effort, result.session, result.tokens, result.attributionVerified], ['vibe', 'glm-5-3', 'high', 'vibe-session', 4321, true]);
  assert.deepEqual(JSON.parse(result.output), REPORT);
  assert.match(result.vibe.home, /^\.nightshift\/runs\/v\/[0-9a-f]{8}\/home$/);
  assert.deepEqual(result.vibe, { version: '3.2.1', home: result.vibe.home, uncomparedKeys: [], attributionFiles: [path.join(artifacts, 'vibe', 'export.json'), path.join(artifacts, 'vibe', 'session', 'generations', '0000000000000000', 'runtime-state.json')], calls: null });
  const home = path.join(fs.realpathSync.native(root), ...result.vibe.home.split('/'));
  const userHome = path.join(path.dirname(home), 'user');
  const flag = name => invocation.args[invocation.args.indexOf(name) + 1];
  assert.deepEqual([flag('--workdir'), flag('--agent'), flag('--output'), flag('--output-dir')], [cwd, 'nightshift-reviewer', 'json', path.join(artifacts, 'vibe')]);
  assert.deepEqual(invocation.args.filter((arg, index) => invocation.args[index - 1] === '--enabled-tools'), ['read_file', 'bash']);
  assert.equal(invocation.args.includes('--trust') || invocation.args.includes('--add-dir') || invocation.args.includes('--resume'), false);
  const keys = Object.keys(invocation.env).map(key => key.toUpperCase());
  assert.deepEqual(keys.filter(key => key.startsWith('VIBE_')), ['VIBE_HOME']);
  assert.equal(keys.includes('ENABLE') || keys.includes('SAVE_DIR'), false);
  // Node's process spawning adds Windows' required variables when an environment lacks them; none is a Vibe settings name.
  const spawnRequired = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME'];
  assert.deepEqual(keys.filter(key => ![...spawnRequired, 'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'MISTRAL_API_KEY', 'VIBE_HOME', 'USERPROFILE', 'HOME'].includes(key)), []);
  assert.equal(invocation.env.MISTRAL_API_KEY, 'fixture-key');
  assert.deepEqual([invocation.env.VIBE_HOME, invocation.env.USERPROFILE, invocation.env.HOME], [home, userHome, userHome]);
  assert.deepEqual(fs.readdirSync(path.dirname(home)).sort(), ['home', 'user']);
  assert.equal(fs.existsSync(path.join(artifacts, 'vibe-home')), false);
  assert.deepEqual(invocation.home, ['agents', 'agents/nightshift-reviewer.toml', 'config.toml', 'prompts', 'prompts/nightshift-reviewer.md', 'trusted_folders.toml']);
  assert.deepEqual([invocation.userHome, invocation.trust], [[], '']);
  for (const line of ['active_model = "glm-5-3"', 'system_prompt_id = "nightshift-reviewer"', 'enabled_tools = ["read_file", "bash"]', '[models."glm-5-3"]', 'name = "zai-glm-5-3"', 'thinking = "high"', 'thinking_levels = ["low", "high", "max"]']) assert.ok(invocation.agent.split('\n').includes(line), line);
  // Since 3.1.5, Vibe ignores these settings in an agent file, so the agent file carries none of them and the home's config.toml carries them all.
  const agentKeys = invocation.agent.split('\n').map(line => line.split(' = ')[0]);
  for (const key of [...Object.keys(vibe.HOME_SETTINGS), 'experiments', '[experiments]', 'experimental_enable_model_catalog']) assert.equal(agentKeys.includes(key), false, key);
  assert.deepEqual(invocation.config.split('\n'), ['enable_telemetry = false', 'enable_mcp = false', 'enable_connectors = false', 'enable_subagents = false', 'enable_background_processes = false', 'include_commit_signature = false', 'include_project_context = false', 'enable_model_catalog = false', 'experimental_enable_registry_skills = false', 'strict_config = true', '', '[experiments]', 'enable = false', '', '[tools.bash]', 'allowlist = ["basename", "cat", "comm", "cut", "date", "diff", "dirname", "du", "file", "find", "fmt", "fold", "grep", "head", "join", "jq", "less", "ls", "md5sum", "more", "nl", "od", "paste", "pwd", "readlink", "sha1sum", "sha256sum", "shasum", "sort", "stat", "sum", "tac", "tail", "tr", "uname", "uniq", "wc", "which"]', 'sensitive_file_patterns = []', '']);
  assert.equal(invocation.systemPrompt, 'You are an independent read-only engineering assessor.');
  assert.match(invocation.prompt, /^Fixture assessment\nReply with only one JSON object that conforms to this JSON schema/);
});

test('the Vibe launcher refuses to launch without the project root its isolation is placed under', async t => {
  // Arrange and Act
  const { artifacts, error, invocation } = await launch(t, { rootless: true });

  // Assert
  assert.equal(error.code, 'vibe-isolation-unavailable');
  assert.equal(invocation, null);
  assert.deepEqual(fs.readdirSync(artifacts), ['control.json']);
});

test('an isolation directory that cannot be allocated makes a Vibe candidate ineligible and leaves nothing behind', async t => {
  // Arrange
  const root = scratch(t, 'allocation');
  const parent = path.join(fs.realpathSync.native(root), '.nightshift', 'runs', 'v');
  const mkdirSync = fs.mkdirSync;
  let collisions = 0;
  t.mock.method(fs, 'mkdirSync', function collideUnderParent(target, ...rest) {
    if (path.dirname(String(target)) === parent) {
      collisions++;
      throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${target}'`), { code: 'EEXIST' });
    }
    return mkdirSync.call(fs, target, ...rest);
  });
  const stubs = { vibeExecutable: () => 'vibe.exe', readVibeVersion: () => '3.2.1' };

  // Act
  const { eligible, dropped } = await vibe.eligibleCandidates([GLM, SOL], root, stubs);
  const sole = await vibe.eligibleCandidates([GLM], root, stubs).then(() => null, error => error);
  const resumed = await vibe.eligibleCandidates([GLM], root, { ...stubs, resuming: true }).then(() => null, error => error);

  // Assert
  assert.deepEqual(eligible, [SOL]);
  assert.equal(sole.code, 'vibe-isolation-unavailable');
  assert.doesNotMatch(sole.message, /review[.]replaces/);
  assert.match(resumed.message, /a fresh dispatch, .* when the resume only finishes a fresh assessment, and review[.]replaces otherwise/);
  assert.deepEqual(dropped.map(item => item.code), ['vibe-isolation-unavailable']);
  assert.match(dropped[0].reason, /Could not allocate a directory under \.nightshift\/runs\/v/);
  assert.equal(collisions, 48);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('a recorded Vibe home is accepted only as the home folder of an isolation directory under the run directory', t => {
  // Arrange
  const root = scratch(t, 'recorded-home');
  const canonical = fs.realpathSync.native(root);
  const valid = '.nightshift/runs/v/0123abcd/home';
  const rejected = [
    null, 42, '', '.nightshift/runs/v/0123abcd', '.nightshift/runs/v/home', '.nightshift/runs/v/0123abcd/user', '.nightshift/runs/v/0123abcd/Home',
    '.nightshift/runs/v/0123ABCD/home', '.nightshift/runs/v/0123abc/home', '.nightshift/runs/v/0123abcd/nested/home', '.nightshift/runs/reviews/review/attempt-1/home',
    '.nightshift\\runs\\v\\0123abcd\\home', '../outside/.nightshift/runs/v/0123abcd/home', path.join(canonical, ...valid.split('/')).split(path.sep).join('/'),
    // Spellings that resolve to the valid home but are not the record the launcher writes.
    `/${valid}`, `./${valid}`, '.nightshift/runs/v/other/../0123abcd/home', '.nightshift//runs/v/0123abcd/home', `${valid}/`,
    ['.nightshift', 'runs', 'v', '0123abcd'].join(path.win32.sep) + '/home',
  ];

  // Act
  const accepted = vibe.recordedHome(root, valid);
  const outcomes = rejected.map(value => [value, vibe.recordedHome(root, value)]);

  // Assert
  assert.equal(accepted, path.join(canonical, ...valid.split('/')));
  for (const [value, outcome] of outcomes) assert.equal(outcome, null, String(value));
});

// The retained stores a resumed attempt's home is seeded from: a session store, a pinned plugin store and the predecessor's prompt.
function retainedSource(root, name) {
  const source = path.join(root, name);
  fs.mkdirSync(path.join(source, 'session', 'generations', '0000000000000000'), { recursive: true });
  fs.writeFileSync(path.join(source, 'session', 'CURRENT'), '{"session_id": "vibe-session"}');
  fs.mkdirSync(path.join(source, 'plugins', 'manifests'), { recursive: true });
  fs.writeFileSync(path.join(source, 'plugins', 'manifests', 'pinned'), 'pinned plugin manifest');
  fs.writeFileSync(path.join(source, 'prompt.md'), 'The reviewer prompt of the earlier attempt, carried byte for byte.');
  return { session: path.join(source, 'session'), plugins: path.join(source, 'plugins'), promptFile: path.join(source, 'prompt.md') };
}

const CALLS = [{ input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 10 }, { input_tokens: 5200, cached_input_tokens: 5000, output_tokens: 30 }];
const CALL_FIGURES = { calls: 2, input: 10200, cached: 9000, firstInput: 5000, firstCached: 4000 };

test('the Vibe launcher resumes a session from its retained stores under the earlier prompt, reads the turn\'s report and journal calls, and refuses a resume without them', async t => {
  // Arrange
  const root = scratch(t, 'resume-source');
  const resume = retainedSource(root, 'retained');

  // Act
  const resumed = await launch(t, { session: 'vibe-session', resume, control: { calls: CALLS } });
  const sourceless = await launch(t, { session: 'vibe-session' });
  const other = await launch(t, { session: 'vibe-session', resume, control: { session: 'other-session' } });
  const fresh = await launch(t, { control: { calls: CALLS } });

  // Assert
  assert.equal(resumed.error, null);
  assert.deepEqual([resumed.result.status, resumed.result.session, resumed.result.attributionVerified], ['complete', 'vibe-session', true]);
  assert.deepEqual(JSON.parse(resumed.result.output), REPORT);
  assert.deepEqual(resumed.result.vibe.calls, CALL_FIGURES);
  const { args } = resumed.invocation;
  assert.equal(args[args.indexOf('--resume') + 1], 'vibe-session');
  assert.deepEqual([args[args.indexOf('--workdir') + 1], args[args.indexOf('--agent') + 1], args.filter((arg, index) => args[index - 1] === '--enabled-tools')], [resumed.cwd, 'nightshift-reviewer', ['read_file', 'bash']]);
  assert.ok(resumed.invocation.agent.split('\n').includes('enabled_tools = ["read_file", "bash"]'));
  for (const entry of ['logs/session/unified/vibe-session/CURRENT', 'logs/session/unified/vibe-session/generations/0000000000000000', 'logs/session/plugins/manifests/pinned', 'agents/nightshift-reviewer.toml', 'trusted_folders.toml']) assert.ok(resumed.invocation.home.includes(entry), entry);
  assert.equal(resumed.invocation.systemPrompt, 'The reviewer prompt of the earlier attempt, carried byte for byte.');
  assert.equal(sourceless.error.code, 'resume-unsupported');
  assert.match(sourceless.error.message, /review\.replaces/);
  assert.equal(sourceless.invocation, null);
  assert.equal(other.result.attributionVerified, false);
  assert.deepEqual(fresh.result.vibe.calls, CALL_FIGURES);
  assert.ok(!fresh.invocation.args.includes('--resume'));
});

test('the report of a resumed Vibe run is taken after the last user message, and the seeding refuses a missing store and leaves no partial home', t => {
  // Arrange
  const root = scratch(t, 'resume-parse');
  const message = (role, text) => ({ type: 'message', role, content: [{ type: 'text', text }] });
  const conversation = [message('user', 'earlier prompt'), message('assistant', '{"requestId": "earlier"}'), message('user', 'prompt'), message('assistant', '{"requestId": "now"}')];

  // Act and Assert
  assert.equal(finalAssistantText(conversation), '{"requestId": "now"}');
  assert.equal(finalAssistantText(conversation.slice(0, 3)), null);
  assert.equal(finalAssistantText(conversation.slice(0, 2)), '{"requestId": "earlier"}');
  assert.throws(() => vibe.createIsolation(root, 'glm-5-3', 'high', 'System text', { sessionId: 'vibe-session', session: path.join(root, 'absent'), plugins: path.join(root, 'absent') }), { code: 'vibe-isolation-unavailable' });
  assert.deepEqual(fs.readdirSync(path.join(root, '.nightshift', 'runs', 'v')), []);
  assert.equal(vibe.journalCalls(path.join(root, 'absent')), null);
});

test('the effort mapping runs GLM at low only for low, and the level read back must be the one written', async t => {
  // Arrange and Act
  const mapped = ['low', 'medium', 'high', 'xhigh', undefined].map(effort => vibe.effortLevel('glm-5-3', effort));
  const low = await launch(t, { effort: 'low' });
  const reset = await launch(t, { effort: 'low', control: { config: cleanConfig('glm-5-3', 'high') } });

  // Assert
  assert.deepEqual(mapped, ['low', 'high', 'high', 'high', 'high']);
  assert.ok(low.invocation.agent.includes('thinking = "low"'));
  assert.equal(low.result.effort, 'low');
  assert.equal(reset.error.code, 'unusable-review');
  assert.match(reset.error.message, /models\.glm-5-3\.thinking/);
  assert.equal(reset.error.tokens, 4321);
  assert.ok(Object.values(vibe.MODELS).every(entry => entry.levels.includes(entry.low) && entry.levels.includes('high')));
});

test('the launcher runs Mistral Large 4 at off for low and high otherwise, while no gate admits it in either role', async t => {
  // Arrange
  const model = 'mistral-large-4';
  const refusal = kind => {
    try {
      validateRequest({ kind, requirements: 'r', rules: 'r', findings: kind === 'skeptic' ? [] : undefined, candidates: [{ host: 'vibe', model, effort: 'high' }] });
      return null;
    } catch (error) {
      return error.code;
    }
  };

  // Act
  const mapped = ['low', 'medium', 'high', 'xhigh', undefined].map(effort => vibe.effortLevel(model, effort));
  const high = await launch(t, { model, effort: 'xhigh' });
  const low = await launch(t, { model, effort: 'low' });

  // Assert
  assert.deepEqual(mapped, ['off', 'high', 'high', 'high', 'high']);
  assert.deepEqual([high.result.status, high.result.model, high.result.effort, low.result.effort], ['complete', model, 'high', 'off']);
  for (const line of ['active_model = "mistral-large-4"', '[models."mistral-large-4"]', 'name = "mistral-large-4"', 'thinking = "high"', 'thinking_levels = ["off", "high"]', 'supports_images = false']) assert.ok(high.invocation.agent.split('\n').includes(line), line);
  assert.ok(low.invocation.agent.includes('thinking = "off"'));
  assert.equal(vibe.newestGlm(), 'glm-5-3');
  assert.deepEqual([refusal('code'), refusal('skeptic')], ['review-strength', 'review-strength']);
});

test('the launcher runs DeepSeek V4.1 Flash at none for low and high otherwise, while no gate admits it in either role', async t => {
  // Arrange
  const model = 'deepseek-4-1';
  const refusal = kind => {
    try {
      validateRequest({ kind, requirements: 'r', rules: 'r', findings: kind === 'skeptic' ? [] : undefined, candidates: [{ host: 'vibe', model, effort: 'high' }] });
      return null;
    } catch (error) {
      return error.code;
    }
  };

  // Act
  const mapped = ['low', 'medium', 'high', 'xhigh', undefined].map(effort => vibe.effortLevel(model, effort));
  const high = await launch(t, { model, effort: 'xhigh' });
  const low = await launch(t, { model, effort: 'low' });

  // Assert
  assert.deepEqual(mapped, ['none', 'high', 'high', 'high', 'high']);
  assert.deepEqual([high.result.status, high.result.model, high.result.effort, low.result.effort], ['complete', model, 'high', 'none']);
  for (const line of ['active_model = "deepseek-4-1"', '[models."deepseek-4-1"]', 'name = "deepseek-v4-1-flash-1017"', 'thinking = "high"', 'thinking_levels = ["none", "low", "high", "max"]', 'supports_images = false']) assert.ok(high.invocation.agent.split('\n').includes(line), line);
  assert.ok(low.invocation.agent.includes('thinking = "none"'));
  assert.equal(vibe.newestGlm(), 'glm-5-3');
  assert.deepEqual([refusal('code'), refusal('skeptic')], ['review-strength', 'review-strength']);
});

test('the effective-configuration check refuses changed, missing and entry differences and passes allowlisted preferences', async t => {
  // Arrange
  const changed = (edit) => { const config = cleanConfig(); edit(config); return { config }; };
  const cases = [
    ['default_agent', changed(config => { config.default_agent = 'auto-approve'; })],
    ['compaction_prompt_id', changed(config => { config.compaction_prompt_id = 'custom'; })],
    ['include_project_context', changed(config => { delete config.include_project_context; })],
    ['disabled_tools', changed(config => { config.disabled_tools = ['ask_user_question']; })],
    ['models.glm-5-3.provider', changed(config => { config.models['glm-5-3'].provider = 'llamacpp'; })],
    ['providers.mistral.api_base', changed(config => { config.providers[0].api_base = 'https://proxy.invalid/v1'; })],
  ];

  // Act
  const refused = [];
  for (const [key, control] of cases) refused.push([key, (await launch(t, { control })).error]);
  const preferences = await launch(t, { control: changed(config => { config.enable_update_checks = false; config.log_level = 'DEBUG'; config.models['glm-5-3'].input_price = 9; config.models['mistral-medium-3.5'].name = 'other'; }) });

  // Assert
  for (const [key, error] of refused) {
    assert.equal(error?.code, 'unusable-review', key);
    assert.ok(error.message.includes(key), `${key}: ${error.message}`);
  }
  assert.equal(preferences.result.status, 'complete');
});

test('the 3.2.1 contract compares the keys that bear on approvals, plugins, subagents and outside paths, and only records retired 3.0.0 fields', async t => {
  // Arrange
  const changed = edit => { const config = cleanConfig(); edit(config); return config; };
  const cases = [
    ['outside_workdir', config => { config.outside_workdir = 'allow'; }],
    ['default_approval_policy', config => { config.default_approval_policy = 'auto-approve'; }],
    ['enable_auto_approve', config => { config.enable_auto_approve = false; }],
    ['enabled_plugins', config => { config.enabled_plugins = ['fixture-plugin']; }],
    ['max_subagents', config => { config.max_subagents = 1; }],
    ['auto_worktree', config => { config.auto_worktree = true; }],
    ['enable_model_catalog', config => { delete config.enable_model_catalog; }],
    ['strict_config', config => { config.strict_config = false; }],
    ['enable_mcp', config => { config.enable_mcp = true; }],
    ['models.glm-5-3.requires', config => { config.models[GLM.model].requires = 'other'; }],
    ['providers.mistral.preserve_api_base', config => { config.providers[0].preserve_api_base = true; }],
    ['providers.mistral.credential_command', config => { config.providers[0].credential_command = ['print-key']; }],
    ['client_cert', config => { config.client_cert = 'C:/certificates/client.pem'; }],
    ['client_key', config => { config.client_key = 'C:/certificates/client.key'; }],
    ['client_key_passphrase', config => { config.client_key_passphrase = 'passphrase'; }],
    ['approval_timeout_seconds', config => { config.approval_timeout_seconds = 0; }],
    ['smart_approve_in_app_server', config => { config.smart_approve_in_app_server = true; }],
    ['experimental_enable_pr_auto_fix', config => { config.experimental_enable_pr_auto_fix = true; }],
  ];
  const retired = changed(config => { config.tool_paths = []; config.smart_approve_default = false; config.experimental_enable_model_catalog = false; });

  // Act
  const differing = cases.map(([key, edit]) => [key, vibe.configurationDifferences(changed(edit), GLM.model, 'high').differing]);
  const preferences = vibe.configurationDifferences(changed(config => { config.vim_keybindings = true; config.agent_max_output_tokens = 4096; config.keep_awake = true; config.enable_user_hints = false; config.experimental_enable_bash_descriptions = true; }), GLM.model, 'high');
  const older = await launch(t, { installed: '3.2.0' });
  const launched = await launch(t, { control: { config: changed(config => { config.outside_workdir = 'allow'; }) } });

  // Assert
  for (const [key, keys] of differing) assert.deepEqual(keys, [key], key);
  assert.deepEqual(preferences, { differing: [], uncompared: [] });
  assert.deepEqual(vibe.configurationDifferences(retired, GLM.model, 'high'), { differing: [], uncompared: ['experimental_enable_model_catalog', 'smart_approve_default', 'tool_paths'] });
  assert.equal(older.error.code, 'vibe-version-unsupported');
  assert.match(older.error.message, /below the supported floor 3\.2\.1/);
  assert.equal(older.invocation, null);
  assert.equal(launched.error.code, 'unusable-review');
  assert.match(launched.error.message, /differs from the launcher's at outside_workdir$/);
});

test('the effective configuration installed Vibe 3.2.1 exported in the launcher isolation matches the 3.2.1 contract', () => {
  // Arrange: the config of a refused-credential run of vibe 3.2.1 on 2026-12-11, with its session log path made neutral. It no longer
  // carries the retired installed_agents, and its migration added jq to the bash allowlist.
  const exported = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'vibe-3.2.1-config.json'), 'utf8'));

  // Act
  const differences = vibe.configurationDifferences(exported, GLM.model, 'high');

  // Assert
  assert.equal(Object.hasOwn(exported, 'installed_agents'), false);
  assert.ok(exported.tools.bash.allowlist.includes('jq'));
  assert.deepEqual(differences, { differing: [], uncompared: [] });
});

test('a configuration refusal of a Vibe newer than the verified version names the version gap, before launch and after an attempt', async t => {
  // Arrange
  const outsidePaths = cleanConfig();
  outsidePaths.outside_workdir = 'allow';
  const gap = /differs from the launcher's at outside_workdir; Vibe 3\.3\.0 is newer than 3\.2\.1, the version this configuration contract was verified against$/;
  const newer = fixture(t, { version: '3.3.0' });
  checkControl(newer.root, { config: outsidePaths, vibeVersion: '3.3.0' });
  await newer.check();
  const verified = fixture(t);
  checkControl(verified.root, { config: outsidePaths });
  await verified.check();

  // Act
  const newerLead = await newer.act({ action: 'dispatch', review: { ...newer.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runAgent: options => agent(options) });
  const verifiedLead = await verified.act({ action: 'dispatch', review: { ...verified.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runAgent: options => agent(options) });
  const launched = await launch(t, { installed: '3.3.0', control: { vibeVersion: '3.3.0', config: outsidePaths } });

  // Assert
  assert.equal(newerLead.receipt.ineligible[0].code, 'vibe-configuration-refused');
  assert.match(newerLead.receipt.ineligible[0].reason, gap);
  assert.deepEqual(newerLead.receipt.ineligible[0].differing, ['outside_workdir']);
  assert.match(verifiedLead.receipt.ineligible[0].reason, /differs from the launcher's at outside_workdir$/);
  assert.equal(launched.error.code, 'unusable-review');
  assert.match(launched.error.message, gap);
  assert.deepEqual([vibe.versionGap('3.2.1'), vibe.versionGap('3.1.5'), vibe.versionGap(null)], ['', '', '']);
});

test('a key the 3.2.1 contract newly compares refuses a Vibe candidate with its code and key, before launch and after an attempt', async t => {
  // Arrange
  const credentialCommand = cleanConfig();
  credentialCommand.providers[0].credential_command = ['print-key'];
  const f = fixture(t);
  checkControl(f.root, { config: credentialCommand });
  await f.check();

  // Act
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runAgent: options => agent(options) });
  const launched = await launch(t, { control: { config: credentialCommand } });

  // Assert
  assert.equal(lead.receipt.host, 'codex');
  assert.deepEqual([lead.receipt.ineligible[0].code, lead.receipt.ineligible[0].differing], ['vibe-configuration-refused', ['providers.mistral.credential_command']]);
  assert.match(lead.receipt.ineligible[0].reason, /differs from the launcher's at providers\.mistral\.credential_command$/);
  assert.equal(launched.error.code, 'unusable-review');
  assert.match(launched.error.message, /differs from the launcher's at providers\.mistral\.credential_command$/);
});

test('a pre-launch check of a newer Vibe that fails while contained names the version gap', async t => {
  // Arrange
  const f = fixture(t, { version: '3.3.0' });
  await f.check();
  // A launch that fails after its runner reports the job empty, as a spawn failure or the check's time bound does.
  const runContained = async (file, args, options) => {
    options.onFinished({ descendantsReclaimed: true, code: null });
    throw new Error('spawn failed');
  };

  // Act
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runContained, runAgent: options => agent(options) });

  // Assert
  assert.equal(lead.receipt.host, 'codex');
  assert.equal(lead.receipt.ineligible[0].code, 'vibe-configuration-refused');
  assert.match(lead.receipt.ineligible[0].reason, /the check failed: spawn failed; Vibe 3\.3\.0 is newer than 3\.2\.1, the version this configuration contract was verified against$/);
  assert.deepEqual(checkWorkers(f).map(worker => [worker.status, worker.terminationEvidence.descendantsReclaimed]), [['complete', true]]);
});

test('fixed-shape Vibe configuration objects record new members and still require every known member', () => {
  // Arrange
  for (const key of FIXED_SHAPE_KEYS) {
    const config = cleanConfig();
    const members = Object.keys(config[key]);
    config[key].future_setting = { arbitrary: ['value'] };

    // Act and Assert
    assert.deepEqual(vibe.configurationDifferences(config, GLM.model, 'high'), { differing: [], uncompared: [key + '.future_setting'] });
    for (const member of members) {
      const missing = cleanConfig();
      delete missing[key][member];
      assert.deepEqual(vibe.configurationDifferences(missing, GLM.model, 'high').differing, [key + '.' + member]);
      const changed = cleanConfig();
      changed[key][member] = 'changed';
      assert.deepEqual(vibe.configurationDifferences(changed, GLM.model, 'high').differing, [key + '.' + member]);
    }
    for (const wrong of [null, [], 'invalid']) {
      const malformed = cleanConfig();
      malformed[key] = wrong;
      assert.deepEqual(vibe.configurationDifferences(malformed, GLM.model, 'high').differing, [key]);
    }
    const absent = cleanConfig();
    delete absent[key];
    assert.deepEqual(vibe.configurationDifferences(absent, GLM.model, 'high').differing, [key]);
  }
});

test('Vibe configuration arrays, open-ended maps and known entry values remain whole-value comparisons', () => {
  // Arrange
  const cases = [
    ['enabled_tools', config => { config.enabled_tools.push('shell'); }],
    ['catalog_model_aliases', config => { config.catalog_model_aliases.other = ['model']; }],
    ['tools', config => { config.tools.read_file = { instructions: 'other' }; }],
    ['tools', config => { delete config.tools.bash; }],
    ['tools', config => { config.tools.bash.sensitive_file_patterns = ['.env']; }],
    ['tools', config => { delete config.tools.bash.allowlist; }],
    ['tools', config => { config.tools.bash.allowlist = [...(config.tools.bash.allowlist ?? []), 'git diff']; }],
    ['tools', config => { config.tools.bash.allowlist = [...(config.tools.bash.allowlist ?? []), 'rg']; }],
    ['models.glm-5-3.thinking_levels', config => { config.models[GLM.model].thinking_levels.push('other'); }],
    ['providers.mistral.extra_headers', config => { config.providers[0].extra_headers = { custom: 'value' }; }],
  ];

  // Act and Assert
  for (const [key, change] of cases) {
    const config = cleanConfig();
    change(config);
    assert.deepEqual(vibe.configurationDifferences(config, GLM.model, 'high').differing, [key]);
  }
});

test('a later Vibe version records new fixed-shape, active-model and provider members through the launcher', async t => {
  // Arrange
  const config = cleanConfig();
  for (const key of FIXED_SHAPE_KEYS) config[key].future_setting = true;
  config.models[GLM.model].future_setting = true;
  config.providers[0].future_setting = true;

  // Act
  const later = await launch(t, { installed: '3.3.0', control: { vibeVersion: '3.3.0', config } });

  // Assert
  assert.equal(later.error, null);
  assert.equal(later.result.status, 'complete');
  assert.deepEqual(later.result.vibe.uncomparedKeys, ['experiments.future_setting', 'models.glm-5-3.future_setting', 'project_context.future_setting', 'providers.mistral.future_setting', 'utility_models.future_setting']);
});

test('Vibe usage preserves valid counts and marks malformed exports unknown in accounting', async t => {
  // Arrange
  const cases = [
    ['negative', { total_tokens: -1 }, null],
    ['fractional', { total_tokens: 1.5 }, null],
    ['unsafe', { total_tokens: Number.MAX_SAFE_INTEGER + 1 }, null],
    ['string', { total_tokens: '4321' }, null],
    ['missing', {}, null],
    ['null', null, null],
    ['zero', { total_tokens: 0 }, 0],
    ['ordinary', { total_tokens: 4321 }, 4321],
  ];

  // Act and Assert
  for (const [name, usage, expected] of cases) {
    const { result, error } = await launch(t, { control: { usage } });
    assert.equal(error, null, name);
    assert.equal(result.tokens, expected, name);
    assert.equal(result.threadTokens, expected, name);
    const accounted = ownTokens({ host: GLM.host, threadTokens: result.threadTokens, attempts: [{ host: GLM.host, status: result.status, tokens: result.tokens }] }, new Map());
    assert.deepEqual({ known: accounted.vibe, unknown: accounted.vibeUnknownAttempts }, { known: expected ?? 0, unknown: expected === null ? 1 : 0 }, name);
  }
});

test('the version floor refuses an older or unreadable Vibe before launch, a version changed after launch, and records a later version', async t => {
  // Arrange and Act
  const older = await launch(t, { installed: '2.9.9' });
  const unreadable = await launch(t, { installed: null });
  const changed = await launch(t, { control: { vibeVersion: '3.2.2' } });
  const later = await launch(t, { installed: '3.3.0', control: { vibeVersion: '3.3.0', config: { ...cleanConfig(), future_setting: true } } });

  // Assert
  for (const refused of [older, unreadable]) {
    assert.equal(refused.error.code, 'vibe-version-unsupported');
    assert.equal(refused.invocation, null);
  }
  assert.equal(changed.error.code, 'unusable-review');
  assert.match(changed.error.message, /version 3\.2\.2 after launching as 3\.2\.1/);
  assert.equal(later.result.status, 'complete');
  assert.deepEqual(later.result.vibe.uncomparedKeys, ['future_setting']);
  assert.deepEqual([vibe.versionSupported('3.2.1'), vibe.versionSupported('10.0.0'), vibe.versionSupported('3.2.0'), vibe.versionSupported('3.1.5'), vibe.versionSupported('2.99.99'), vibe.versionSupported(null)], [true, true, false, false, false, false]);
});

test('a failed Vibe attempt names the error export.json reports, else the end of stderr, and a mixed journal is unattributed', async t => {
  // Arrange and Act
  const reported = await launch(t, { control: { outcome: 'infrastructure_failure', error: { message: 'Rate limited', code: '429' }, exitCode: 1 } });
  const silent = await launch(t, { control: { outcome: 'deadline', stderr: 'deadline reached after 60 s', exitCode: 1 } });
  const mixed = await launch(t, { control: { generations: ['glm-5-3', 'mistral-medium-3.5'] } });
  const unknown = await launch(t, { model: 'glm-5-4' });

  // Assert
  assert.deepEqual([reported.result.status, reported.result.hostFailure], ['failed', 'Rate limited (429)']);
  assert.deepEqual([silent.result.status, silent.result.hostFailure], ['failed', 'deadline reached after 60 s']);
  assert.equal(mixed.result.attributionVerified, false);
  assert.equal(unknown.error.code, 'vibe-model-unknown');
});

test('the Vibe report is the last untagged or json fenced block, else the outermost braces, and the journal names one model', t => {
  // Arrange
  const root = scratch(t, 'parse');
  const journal = (name, models) => models.map((model, index) => {
    const file = path.join(root, name, 'session', 'generations', String(index), 'runtime-state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ session_metadata: { active_model: model } }));
    return file;
  });

  // Act and Assert
  assert.equal(reportText('I have checked it.\n\n```json\n{"a": {"b": 1}}\n```'), '{"a": {"b": 1}}');
  assert.equal(reportText('Report: {"a": 1} done'), '{"a": 1}');
  assert.equal(reportText('I checked the helper:\n\n```typescript\nconst x = 1;\n```\n\nHere is the report:\n\n```json\n{"a": 1}\n```'), '{"a": 1}');
  assert.equal(reportText('```typescript\nconst x = 1;\n```\nThen {"b": 2}'), '{"b": 2}');
  assert.equal(reportText(null), null);
  assert.equal(vibe.journalModel(journal('same', ['glm-5-3', 'glm-5-3'])), 'glm-5-3');
  assert.equal(vibe.journalModel(journal('mixed', ['glm-5-3', 'mistral-medium-3.5'])), null);
  assert.equal(vibe.journalModel([]), null);
  assert.ok(vibe.OUTPUT_LIMIT < 32 * 1024 * 1024);
});

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

let sessions = 0;

// A fixture host for runtime dispatches: on Vibe it writes the export, journal and JSON output entries a real attempt leaves and
// returns the launcher's attribution record; on Claude and Codex it writes their native events, as the other runtime tests do.
function agent(options, { findings = [], closures, positions, dimensions, calls } = {}) {
  calls?.push(options);
  fs.mkdirSync(options.artifacts, { recursive: true });
  const request = JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
  const report = { requestId: request.id, status: 'complete', coverage: (dimensions ?? request.dimensions).map(dimension => ({ dimension, evidence: 'Assessed the change' })), findings, probes: [], summary: 'Fixture report', toolFailure: '' };
  if (request.kind !== 'skeptic') {
    report.closures = request.continues && !request.dialogue ? closures ?? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves it' })) : [];
    report.positions = request.dialogue ? positions ?? request.dialogue.findingIds.map(id => ({ id, position: 'maintain', evidence: 'The finding still holds' })) : [];
  }
  const session = options.session ?? `session-${++sessions}`;
  if (options.host === 'vibe') {
    const exportDirectory = path.join(options.artifacts, 'vibe');
    const state = path.join(exportDirectory, 'session', 'generations', '0000000000000000', 'runtime-state.json');
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(path.join(exportDirectory, 'export.json'), JSON.stringify({ session_id: session, outcome: 'finished', vibe_version: '3.2.1' }));
    fs.writeFileSync(state, JSON.stringify({ session_metadata: { active_model: options.model } }));
    const entries = [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: `Report:\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] }];
    fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    // The recorded home is a well-shaped placeholder that is never created, so these receipts cannot resume; resume tests launch the
    // fake Vibe through the real launcher, which creates the home it records.
    return { host: 'vibe', model: options.model, effort: vibe.effortLevel(options.model, options.effort), session, attributionVerified: true, status: 'complete', output: reportFromEntries(entries), tokens: 100, threadTokens: 100, vibe: { version: '3.2.1', home: '.nightshift/runs/v/00000000/home', uncomparedKeys: [], attributionFiles: [path.join(exportDirectory, 'export.json'), state] } };
  }
  const events = options.host === 'codex'
    ? [{ id: 2, result: { thread: { id: session }, model: options.model } }, { method: 'item/completed', params: { threadId: session, item: { type: 'agentMessage', text: JSON.stringify(report) } } }, { method: 'turn/completed', params: { threadId: session, turn: { status: 'completed' } } }]
    : [{ type: 'assistant', session_id: session, message: { model: options.model, content: [] } }, { type: 'result', session_id: session, subtype: 'success', is_error: false, structured_output: report }];
  fs.writeFileSync(path.join(options.artifacts, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  return { host: options.host, model: options.model, effort: options.effort, session, attributionVerified: true, status: 'complete', output: report, tokens: 0 };
}

// A committed project with an uncommitted change and a run whose operations go through the runtime boundary, with Vibe's executable
// and version stubbed so eligibility does not depend on the machine.
function fixture(t, { tasks = [{ id: 'task', title: 'Work', agreement: { source: 'User', outcome: 'Change both paths correctly' } }], limits, version = '3.2.1' } = {}) {
  const parent = path.resolve(__dirname, '../.tmp/vibe-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'run-'));
  git(root, ['init', '--quiet']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'before\r\n');
  fs.writeFileSync(path.join(root, 'spec.md'), '# Spec\r\n\r\nChange both paths.\r\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Project\r\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Nightshift fixture', '-c', 'user.email=a.stenlund@gmail.com', 'commit', '--quiet', '-m', 'test(fixture): establish vibe baseline']);
  const baseSha = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'subject.txt'), 'after\r\n');
  const store = new RunStore(root, { create: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.create({ mechanism: fixtureContinuation(), objective: 'Deliver the accepted change', authority: 'User agreed the scope', controller: actor, controllerClaim: fixtureControllerClaim(actor), tasks, ...(limits ? { limits } : {}) });
  const base = { baseSha, requirements: 'Change both paths correctly', rules: 'Do not mutate reviewed inputs.' };
  // The pre-launch check passes unrecorded here; the tests of the check itself run the recorded check against the fake Vibe.
  const passingCheck = () => async ({ version: observed }) => ({ version: observed, uncompared: [] });
  const stubs = { vibeExecutable: () => 'vibe.exe', readVibeVersion: () => version, recordedVibeCheck: passingCheck };
  const act = (request, overrides = {}) => executeWithFixtureController(root, { actor, revision: store.read().revision, taskId: 'task', ...request }, { ...stubs, ...overrides });
  const receipt = result => path.relative(root, result.receiptFile).split(path.sep).join('/');
  const dispatch = (review, options = {}, taskId = 'task') => act({ action: 'dispatch', taskId, review: { ...base, ...review } }, { runAgent: agentOptions => agent(agentOptions, options) });
  const task = (id = 'task') => store.read().tasks.find(item => item.id === id);
  const brief = (id = 'task') => obligationBrief(store.read()).next.find(item => item.id === id);
  const check = (taskId = 'task') => act({ action: 'check', taskId, check: { name: 'Fixture check', executable: process.execPath, args: ['--version'], paths: ['subject.txt'] } });
  return { root, store, base, act, receipt, dispatch, task, brief, check };
}

const finding = id => ({ id, severity: 'important', required: true, consequence: 'The fixture boundary fails', evidence: 'Concrete branch through the boundary', surfaces: [], basis: [] });
const verdict = id => ({ id, verdict: 'confirmed', evidence: 'Reproduced against the change', value: 'Worth fixing', repairProposal: 'Correct the boundary where both branches meet' });

for (const kind of ['code', undefined]) {
  test(`a clean fresh Vibe ${kind ?? 'omitted-kind'} lead is imported and meets the code task's review gate`, async t => {
    // Arrange
    const f = fixture(t);
    const calls = [];
    await f.check();

    // Act
    const lead = await f.dispatch({ ...(kind ? { kind } : {}), candidates: [GLM] }, { calls });
    await f.act({ action: 'review', receipt: f.receipt(lead) });

    // Assert
    assert.equal(lead.receipt.host, 'vibe');
    assert.equal(lead.receipt.kind, 'code');
    assert.equal(lead.receipt.strength, 'strong');
    assert.equal(lead.receipt.vibeVersion, '3.2.1');
    assert.match(calls[0].prompt, /run_typescript sandbox can load project files through read_file, but the runtime neither records nor checks what runs there, so a sandbox run is not execution evidence of the project, even of project code it loaded: a deciding claim that needs execution goes through a probe request/);
    assert.ok(calls[0].prompt.includes(`Your working directory is ${calls[0].cwd}: read context/diff.patch`));
    assert.match(calls[0].prompt, /Search with your bash tool, such as grep -rn <pattern> project or find project -name <glob>, by relative path, one search per call: Vibe runs only read-only commands inside your working directory and refuses any write, redirection, command substitution or xargs, and any path outside it\./);
    assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
  });
}

test('a clean fresh Vibe spec lead meets a spec task\'s gate', async t => {
  // Arrange
  const f = fixture(t, { tasks: [{ id: 'task', title: 'Spec', kind: 'spec', agreement: { source: 'User', outcome: 'Settle the spec', spec: 'spec.md' } }] });

  // Act
  const lead = await f.dispatch({ kind: 'spec', candidates: [GLM] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });

  // Assert
  assert.deepEqual(lead.receipt.dimensions, DIMENSIONS.spec);
  assert.equal(reviewGate(f.root, f.task(), f.store.read()), true);
});

test('a clean fresh Vibe docs lead makes the task\'s docs review current', async t => {
  // Arrange
  const f = fixture(t);

  // Act
  const lead = await f.dispatch({ kind: 'docs', candidates: [GLM] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });

  // Assert
  assert.deepEqual(lead.receipt.dimensions, DIMENSIONS.docs);
  assert.equal(f.brief().docsReviewCurrent, true);
});

test('a GLM skeptic on Vibe is admitted at dispatch and its receipt imports', async t => {
  // Arrange
  const f = fixture(t);
  const lead = await f.dispatch({ kind: 'code', candidates: [OPUS] }, { findings: [finding('boundary')] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const findings = f.task().findings;

  // Act
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [GLM], findings }, { findings: findings.map(item => verdict(item.id)) });
  const imported = readReceipt(f.root, f.receipt(skeptic), f.store.read(), 'task');

  // Assert
  assert.deepEqual([skeptic.receipt.host, skeptic.receipt.model], ['vibe', 'glm-5-3']);
  assert.deepEqual([imported.host, imported.model], ['vibe', 'glm-5-3']);
});

test('the glm alias resolves to the newest launcher entry for a candidate and a required model, and the receipt records it', async t => {
  // Arrange
  const f = fixture(t);
  const calls = [];
  const requested = { requirements: 'r', rules: 'r', candidates: [{ host: 'vibe', model: 'glm' }], requiredModel: 'glm' };

  // Act
  validateRequest(requested);
  const lead = await f.dispatch({ kind: 'code', candidates: [{ host: 'vibe', model: 'glm', effort: 'xhigh' }], requiredModel: 'glm' }, { calls });
  const mismatch = () => validateRequest({ requirements: 'r', rules: 'r', candidates: [SOL], requiredModel: 'glm' });

  // Assert
  assert.equal(vibe.newestGlm(), 'glm-5-3');
  assert.deepEqual([requested.candidates[0].model, requested.requiredModel], ['glm-5-3', 'glm-5-3']);
  assert.deepEqual([calls[0].model, lead.receipt.model, lead.receipt.effort], ['glm-5-3', 'glm-5-3', 'high']);
  assert.throws(mismatch, { code: 'model-requirement' });
});

test('an ineligible Vibe candidate is dropped before reservation, consuming no dispatch, and a sole one fails before any worker', async t => {
  // Arrange
  const f = fixture(t, { limits: { maxDispatches: 1 } });
  const calls = [];
  const later = { host: 'vibe', model: 'glm-5-4', effort: 'high' };

  // Act
  const sole = await f.dispatch({ kind: 'code', candidates: [later] }).then(() => null, error => error);
  const workersAfterSole = f.store.read().workers.length;
  const dropped = await f.dispatch({ kind: 'code', candidates: [later, SOL], substitutionReason: 'GLM first, Sol as fallback' }, { calls });
  const old = fixture(t, { version: '2.9.0' });
  const oldRefused = await old.dispatch({ kind: 'code', candidates: [GLM] }).then(() => null, error => error);
  const previousFloor = fixture(t, { version: '3.1.5' });
  const previousFloorRefused = await previousFloor.dispatch({ kind: 'code', candidates: [GLM] }).then(() => null, error => error);
  const unreadable = fixture(t, { version: null });
  const unreadableRefused = await unreadable.dispatch({ kind: 'code', candidates: [GLM] }).then(() => null, error => error);

  // Assert
  assert.equal(sole.code, 'vibe-model-unknown');
  assert.equal(workersAfterSole, 0);
  assert.deepEqual(calls.map(call => call.host), ['codex']);
  assert.equal(f.store.read().dispatches, 1);
  assert.deepEqual(dropped.receipt.ineligible, [{ host: 'vibe', model: 'glm-5-4', code: 'vibe-model-unknown', reason: 'The Vibe launcher has no entry for glm-5-4' }]);
  assert.equal(dropped.receipt.substitution, 'GLM first, Sol as fallback');
  assert.deepEqual([oldRefused.code, old.store.read().workers.length], ['vibe-version-unsupported', 0]);
  assert.deepEqual([previousFloorRefused?.code, previousFloor.store.read().workers.length], ['vibe-version-unsupported', 0]);
  assert.match(previousFloorRefused.message, /Vibe 3\.1\.5 is below the supported floor 3\.2\.1/);
  assert.deepEqual([unreadableRefused.code, unreadable.store.read().workers.length], ['vibe-version-unsupported', 0]);
});

for (const mode of ['preparation', 'failed-fallback']) {
  test('eligibility metadata survives a registered CLI failure: ' + mode, async t => {
    // Arrange
    const f = fixture(t);
    const later = { host: 'vibe', model: 'glm-5-4', effort: 'high' };
    const ineligible = [{ host: 'vibe', model: 'glm-5-4', code: 'vibe-model-unknown', reason: 'The Vibe launcher has no entry for glm-5-4' }];
    const substitutionReason = 'Fixture GLM was unavailable, so use Sol';
    fs.mkdirSync(path.join(f.root, 'artifact-directory'));
    let calls = 0;

    // Act
    await assert.rejects(f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [later, SOL], substitutionReason, ...(mode === 'preparation' ? { artifactPaths: ['artifact-directory'] } : {}) } }, { runAgent: () => {
      calls++;
      throw Object.assign(new Error('Fixture fallback failed'), { code: 'unusable-review', tokens: 7 });
    } }));

    // Assert
    const state = f.store.read();
    const worker = state.workers.at(-1);
    assert.equal(worker.status, 'failed');
    assert.deepEqual(worker.ineligible, ineligible);
    assert.equal(worker.substitutionReason, substitutionReason);
    assert.equal(calls, mode === 'preparation' ? 0 : 1);
    assert.equal(state.dispatches, calls);
    if (mode === 'failed-fallback') {
      const directory = path.join(f.root, worker.artifactDirectory);
      const failure = JSON.parse(fs.readFileSync(path.join(directory, 'failure.json'), 'utf8'));
      assert.deepEqual(failure.ineligible, ineligible);
      assert.equal(failure.substitutionReason, substitutionReason);
      assert.equal(failure.attempts.length, 1);
      assert.equal(failure.attempts[0].tokens, 7);
    }
  });
}

test('time is reserved only for the eligible candidates, as the dispatch reserves it after dropping ineligible ones', async t => {
  // Arrange
  const root = scratch(t, 'reserve');
  const context = { operationDeadlineUtc: new Date(Date.now() + OPERATION_EXIT_MARGIN_MS + 150000).toISOString() };
  const stubs = { vibeExecutable: () => 'vibe.exe', readVibeVersion: () => '3.2.1' };
  const reserve = async candidates => requireDispatchFits({ limits: {} }, context, (await vibe.eligibleCandidates(candidates, root, stubs)).eligible.length, 100000);

  // Act and Assert
  await reserve([{ host: 'vibe', model: 'glm-5-4' }, SOL]);
  await assert.rejects(reserve([GLM, SOL]), { code: 'operation-time-limit' });
  // The eligibility check creates a real isolation and removes it.
  assert.deepEqual(fs.readdirSync(path.join(root, '.nightshift', 'runs', 'v')), []);
});

test('a Vibe candidate whose throwaway isolation the filesystem keeps is still eligible', async t => {
  // Arrange
  const root = scratch(t, 'kept');
  const parent = path.join(fs.realpathSync.native(root), '.nightshift', 'runs', 'v');
  const rmSync = fs.rmSync;
  t.mock.method(fs, 'rmSync', function refuseUnderParent(target, ...rest) {
    if (path.dirname(String(target)) === parent) throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${target}'`), { code: 'EBUSY' });
    return rmSync.call(fs, target, ...rest);
  });
  const stubs = { vibeExecutable: () => 'vibe.exe', readVibeVersion: () => '3.2.1' };

  // Act
  const { eligible, dropped, versions } = await vibe.eligibleCandidates([GLM], root, stubs);

  // Assert
  assert.deepEqual([eligible, dropped, versions], [[GLM], [], ['3.2.1']]);
  assert.equal(fs.readdirSync(parent).length, 1);
});

// Rewrites a collected Vibe receipt so that only the guard under test can refuse it.
function rewrite(f, result, edit) {
  const saved = JSON.parse(fs.readFileSync(result.receiptFile, 'utf8'));
  edit(saved);
  fs.writeFileSync(result.receiptFile, JSON.stringify(saved));
}

test('Vibe receipt import reads exactly its listed attribution files and refuses every gap or change', async t => {
  // Arrange
  const f = fixture(t);
  const read = result => () => readReceipt(f.root, f.receipt(result), f.store.read(), 'task');
  const fresh = async () => f.dispatch({ kind: 'code', candidates: [GLM] });
  const changedExport = await fresh();
  fs.appendFileSync(path.join(f.root, changedExport.receipt.attributionEvidence[0].path), ' ');
  const changedJournal = await fresh();
  fs.appendFileSync(path.join(f.root, changedJournal.receipt.attributionEvidence[1].path), ' ');
  const absent = await fresh();
  rewrite(f, absent, saved => { delete saved.attributionEvidence; });
  const empty = await fresh();
  rewrite(f, empty, saved => { saved.attributionEvidence = []; });
  const omitted = await fresh();
  const extra = path.join(f.root, path.dirname(omitted.receipt.attributionEvidence[1].path), '..', '0000000000000001', 'runtime-state.json');
  fs.mkdirSync(path.dirname(extra), { recursive: true });
  fs.writeFileSync(extra, JSON.stringify({ session_metadata: { active_model: 'glm-5-3' } }));
  const otherFile = await fresh();
  rewrite(f, otherFile, saved => { saved.attributionEvidence = [...saved.attributionEvidence, { path: 'README.md', sha256: hash(fs.readFileSync(path.join(f.root, 'README.md'))) }]; });
  const coverage = await fresh();
  rewrite(f, coverage, saved => { saved.coverageEvidence = saved.coverageEvidence.replace('Assessed the change', 'Assessed something else'); });
  const codex = await f.dispatch({ kind: 'code', candidates: [SOL] });
  rewrite(f, codex, saved => { saved.attributionEvidence = changedExport.receipt.attributionEvidence; });
  const clean = await fresh();

  // Act and Assert
  assert.throws(read(changedExport), { code: 'changed-result' });
  assert.throws(read(changedJournal), { code: 'changed-result' });
  assert.throws(read(absent), { code: 'unattributed-review' });
  assert.throws(read(empty), { code: 'unattributed-review' });
  assert.throws(read(omitted), { code: 'unattributed-review', message: /every generation/ });
  assert.throws(read(otherFile), { code: 'unattributed-review' });
  assert.throws(read(coverage), { code: 'changed-result' });
  assert.throws(read(codex), { code: 'unattributed-review', message: /Only a Vibe receipt/ });
  assert.equal(read(clean)().host, 'vibe');
});

// Runs the real launcher against the fake Vibe executable inside a runtime dispatch, reporting the findings given and the closures and
// positions a continued dispatch owes, as the fixture agent does.
async function launchedVibe(options, version, control = {}, { findings = [], ...fields } = {}) {
  const request = JSON.parse(fs.readFileSync(path.join(options.artifacts, '..', 'request.json'), 'utf8'));
  fs.mkdirSync(options.artifacts, { recursive: true });
  const report = { ...REPORT, ...fields, requestId: request.id, findings, coverage: request.dimensions.map(dimension => ({ dimension, evidence: 'Assessed the fixture' })) };
  report.closures = request.continues && !request.dialogue ? request.pendingClosures.map(finding => ({ id: finding.id, closed: true, evidence: 'The repair resolves it' })) : [];
  report.positions = request.dialogue ? request.dialogue.findingIds.map(id => ({ id, position: 'maintain', evidence: 'The finding still holds' })) : [];
  // A fresh launch starts a session of its own, as a real one does; a resumed launch continues the one it was given.
  const session = options.session ?? `vibe-session-${++sessions}`;
  fs.writeFileSync(path.join(options.artifacts, 'control.json'), JSON.stringify({ model: options.model, vibeVersion: version, config: cleanConfig(), report, session, ...control }));
  return runVibe({ ...options, executable: process.execPath, commandPrefix: [FAKE_VIBE], readVibeVersion: () => version, env: { ...process.env, MISTRAL_API_KEY: 'fixture-key' } });
}

// A dispatch's saved assignment, its private copy and the launcher's record of how its one Vibe attempt was invoked.
function dispatched(f, result) {
  const directory = path.dirname(result.receiptFile);
  const request = JSON.parse(fs.readFileSync(path.join(directory, 'request.json'), 'utf8'));
  const attempt = path.join(directory, 'attempt-1');
  return { directory, request, attempt, workspace: path.join(f.root, ...request.workspace.split('/')), invocation: JSON.parse(fs.readFileSync(path.join(attempt, 'invocation.json'), 'utf8')) };
}

// A lead reviewer through the real launcher that raised one finding, validated, disposed, repaired and checked, so its closure is owed.
async function repairedLead(f) {
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { runAgent: options => launchedVibe(options, '3.2.1', {}, { findings: [finding('boundary')] }) });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const findings = f.task().findings;
  const skeptic = await f.dispatch({ kind: 'skeptic', candidates: [OPUS], findings }, { findings: findings.map(item => verdict(item.id)) });
  for (const item of findings) await f.act({ action: 'validate', receipt: f.receipt(skeptic), findingId: item.id });
  for (const item of findings) await f.act({ action: 'dispose', findingId: item.id, disposition: 'implement', reason: 'Required outcome', obligation: { classification: 'required', basis: 'The accepted outcome' } });
  fs.writeFileSync(path.join(f.root, 'subject.txt'), 'repaired\r\n');
  await f.act({ action: 'repair', findingIds: findings.map(item => item.id) });
  await f.check();
  return { lead, findings };
}

test('a Vibe lineage resumes in its refreshed copy from the retained stores, closes its finding, takes a dialogue turn, and is replaced once a resume fails in the session', async t => {
  // Arrange
  const f = fixture(t);
  const { lead, findings } = await repairedLead(f);
  const before = dispatched(f, lead);
  const route = f.brief().review.resumeTargets.map(item => [item.requestId, item.continue]);
  const prompts = [];
  const resumedVibe = options => { prompts.push(options.prompt); return launchedVibe(options, '3.2.1', { calls: CALLS }); };

  // Act
  const resumed = await f.act({ action: 'dispatch', review: { ...f.base, rules: 'Rules that changed since the first dispatch.', kind: 'code', resume: lead.receipt.requestId } }, { runAgent: resumedVibe });
  const after = dispatched(f, resumed);
  await f.act({ action: 'review', receipt: f.receipt(resumed) });
  // The disposable copies were cleared since, so the lineage's copy is recreated at the same path.
  fs.rmSync(after.workspace, { recursive: true });
  const dialogue = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: resumed.receipt.requestId, dialogue: { findingIds: [findings[0].id], message: 'Does the finding still hold?' } } }, { runAgent: resumedVibe });
  const turn = dispatched(f, dialogue);
  await f.act({ action: 'dialogue', receipt: f.receipt(dialogue) });
  const lost = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: dialogue.receipt.requestId, dialogue: { findingIds: [findings[0].id], message: 'Does the repair hold?' } } }, { runAgent: options => { options.onProcess(1); throw Object.assign(new Error('Fixture session context exhausted'), { code: 'unusable-review', descendantsReclaimed: true }); } }).then(() => null, error => error);
  const routeAfterLoss = closureRoute(f.root, f.store.read(), dialogue.receipt.requestId);
  const replacement = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', replaces: dialogue.receipt.requestId, candidates: [GLM] } }, { runAgent: options => launchedVibe(options, '3.2.1') });

  // Assert
  assert.deepEqual(route, [[lead.receipt.requestId, 'resume']]);
  assert.deepEqual(resumed.receipt.continues, { kind: 'resumed', requestId: lead.receipt.requestId, session: lead.receipt.session, purpose: 'repairs' });
  assert.equal(resumed.receipt.session, lead.receipt.session);
  assert.deepEqual([after.request.workspace, turn.request.workspace], [before.request.workspace, before.request.workspace]);
  assert.equal(after.invocation.args[after.invocation.args.indexOf('--resume') + 1], lead.receipt.session);
  assert.equal(after.invocation.args[after.invocation.args.indexOf('--workdir') + 1], before.workspace);
  for (const entry of [`logs/session/unified/${lead.receipt.session}/CURRENT`, 'logs/session/plugins/manifests/fixture']) assert.ok(after.invocation.home.includes(entry), entry);
  assert.equal(after.invocation.systemPrompt, before.invocation.systemPrompt);
  assert.equal(fs.readFileSync(path.join(after.directory, 'system.md'), 'utf8').includes('Rules that changed since the first dispatch.'), true);
  assert.ok(prompts[0].includes('Applicable rules for this turn, which govern this assessment as the system prompt of a fresh dispatch would:\nRules that changed since the first dispatch.'));
  assert.ok(!fs.readFileSync(path.join(before.attempt, 'prompt.md'), 'utf8').includes('Applicable rules for this turn'));
  assert.match(prompts[0], /continuing your own earlier work as the strong lead reviewer/);
  assert.ok(prompts[0].includes(`This dispatch refreshed the private copy of the project at ${before.workspace}, which is your current working directory; it now holds the current snapshot`));
  assert.match(prompts[0], /What you read in earlier turns may be stale/);
  assert.deepEqual(resumed.receipt.vibeCalls, CALL_FIGURES);
  assert.equal(lead.receipt.vibeCalls, null);
  assert.deepEqual([fs.existsSync(path.join(after.workspace, 'project')), fs.existsSync(path.join(after.workspace, 'context', 'diff.patch'))], [false, true]);
  assert.equal(f.task().findings[0].pendingClosure, undefined);
  assert.equal(f.task().findings[0].closures.at(-1).closed, true);
  assert.deepEqual(dialogue.receipt.positions.map(item => item.position), ['maintain']);
  assert.ok(fs.existsSync(path.join(f.root, ...dialogue.receipt.vibeHome.split('/'), 'logs', 'session', 'unified', lead.receipt.session, 'CURRENT')));
  const homes = [lead, resumed, dialogue].map(result => result.receipt.vibeHome);
  for (const home of homes) assert.match(home, /^\.nightshift\/runs\/v\/[0-9a-f]{8}\/home$/);
  assert.equal(new Set(homes).size, 3);
  assert.deepEqual(resumed.receipt.attempts.map(attempt => attempt.vibeHome), [resumed.receipt.vibeHome]);
  const launchedHome = result => path.join(fs.realpathSync.native(f.root), ...result.receipt.vibeHome.split('/'));
  assert.deepEqual([after.invocation.env.VIBE_HOME, turn.invocation.env.VIBE_HOME], [launchedHome(resumed), launchedHome(dialogue)]);
  assert.equal(fs.existsSync(path.join(turn.attempt, 'vibe-home')), false);
  assert.equal(lost.code, 'resume-failed');
  assert.equal(routeAfterLoss, 'replace');
  assert.deepEqual(replacement.receipt.continues, { kind: 'replacement', requestId: dialogue.receipt.requestId });
  assert.notEqual(dispatched(f, replacement).request.workspace, before.request.workspace);
});

test('a Vibe receipt from an earlier release, which records no home, resumes from its attempt\'s own vibe-home folder into a short home', async t => {
  // Arrange
  const f = fixture(t);
  const { lead } = await repairedLead(f);
  const before = dispatched(f, lead);
  const shortHome = path.join(f.root, ...lead.receipt.vibeHome.split('/'));
  fs.cpSync(shortHome, path.join(before.attempt, 'vibe-home'), { recursive: true });
  fs.rmSync(path.dirname(shortHome), { recursive: true });
  rewrite(f, lead, saved => {
    delete saved.vibeHome;
    for (const attempt of saved.attempts) delete attempt.vibeHome;
  });
  const route = closureRoute(f.root, f.store.read(), lead.receipt.requestId);

  // Act
  const resumed = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: lead.receipt.requestId } }, { runAgent: options => launchedVibe(options, '3.2.1') });

  // Assert
  const after = dispatched(f, resumed);
  assert.equal(route, 'resume');
  assert.equal(resumed.receipt.session, lead.receipt.session);
  for (const entry of [`logs/session/unified/${lead.receipt.session}/CURRENT`, 'logs/session/plugins/manifests/fixture']) assert.ok(after.invocation.home.includes(entry), entry);
  assert.equal(after.invocation.systemPrompt, before.invocation.systemPrompt);
  assert.match(resumed.receipt.vibeHome, /^\.nightshift\/runs\/v\/[0-9a-f]{8}\/home$/);
  assert.equal(after.invocation.env.VIBE_HOME, path.join(fs.realpathSync.native(f.root), ...resumed.receipt.vibeHome.split('/')));
});

for (const role of ['an unfinished fresh assessment', 'an owed repair check']) test(`status offers another reviewer for ${role} once its Vibe host is refused`, async t => {
  // Arrange
  const f = fixture(t);
  await f.act({ action: 'start-task' });
  await f.check();
  await f.act({ action: 'advance' });
  const probe = { id: 'evidence', purpose: 'Resolve missing evidence', executable: process.execPath, args: ['--version'], paths: [], timeoutMs: 10000, files: [] };
  const unfinished = async () => {
    const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { runAgent: options => launchedVibe(options, '3.2.1', {}, { status: 'incomplete', probes: [probe] }) });
    await f.act({ action: 'review', receipt: f.receipt(lead) });
    await f.act({ action: 'probe', receipt: f.receipt(lead), probeId: probe.id });

    return lead;
  };
  const fresh = role === 'an unfinished fresh assessment';
  const lead = fresh ? await unfinished() : (await repairedLead(f)).lead;
  const { requestId } = lead.receipt;
  const offered = () => obligationBrief(f.store.read()).conditions.filter(entry => entry.code === 'review-required').flatMap(entry => entry.ways)
    .filter(way => way.operation === 'dispatch').map(({ fields: { review } }) => ({ kind: review.kind, resume: review.resume, replaces: review.replaces }));
  const before = offered();
  const workers = f.store.read().workers.length;

  // Act
  const refused = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: requestId } }, { vibeExecutable: () => { throw new Error('No trusted executable was found'); } }).then(() => null, error => error);
  const after = offered();

  // Assert
  assert.equal(refused?.code, 'vibe-version-unsupported');
  assert.equal(f.store.read().workers.length, workers);
  assert.ok(before.some(way => way.resume === requestId));
  assert.ok(!after.some(way => way.resume === requestId));
  assert.ok(after.some(way => (fresh ? way.kind === 'code' && way.replaces === undefined : way.replaces === requestId)));
});

test('a Vibe resume is refused before any worker when its retained source cannot be reused, and closure then routes to replacement', async t => {
  // Arrange: each case has its own run, because a pass admits no repair of another lead's finding while an answer is owed.
  const lead = async () => {
    const f = fixture(t);

    return { f, ...(await repairedLead(f)).lead };
  };
  const refusal = async ({ f, receipt: { requestId } }) => {
    const workers = f.store.read().workers.length;
    const error = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', resume: requestId } }, { runAgent: options => launchedVibe(options, '3.2.1') }).then(() => null, error => error);
    return { code: error?.code, message: error?.message, registered: f.store.read().workers.length - workers, route: closureRoute(f.root, f.store.read(), requestId) };
  };
  const held = await lead();
  fs.mkdirSync(path.join(dispatched(held.f, held).workspace, 'project'));
  const changed = await lead();
  fs.appendFileSync(path.join(changed.f.root, changed.receipt.attributionEvidence[0].path), ' ');
  const homeOf = result => path.join(result.f.root, ...result.receipt.vibeHome.split('/'));
  const unpinned = await lead();
  fs.rmSync(path.join(homeOf(unpinned), 'logs', 'session', 'plugins'), { recursive: true });
  const promptless = await lead();
  fs.rmSync(path.join(homeOf(promptless), 'prompts', 'nightshift-reviewer.md'));
  const misplaced = await lead();
  const attemptHome = `${path.posix.dirname(misplaced.receipt.eventFile)}/home`;
  fs.cpSync(homeOf(misplaced), path.join(misplaced.f.root, ...attemptHome.split('/')), { recursive: true });
  rewrite(misplaced.f, misplaced, saved => { saved.vibeHome = attemptHome; });

  // Act
  const outcomes = { held: await refusal(held), changed: await refusal(changed), unpinned: await refusal(unpinned), promptless: await refusal(promptless), misplaced: await refusal(misplaced) };
  fs.rmdirSync(path.join(dispatched(held.f, held).workspace, 'project'));
  const released = closureRoute(held.f.root, held.f.store.read(), held.receipt.requestId);

  // Assert
  for (const [name, outcome] of Object.entries(outcomes)) {
    assert.equal(outcome.code, 'resume-unsupported', name);
    assert.match(outcome.message, /review\.replaces/, name);
    assert.deepEqual([outcome.registered, outcome.route], [0, 'replace'], name);
  }
  assert.match(outcomes.held.message, /still holds a project folder/);
  assert.match(outcomes.changed.message, /attribution evidence changed after collection/);
  assert.match(outcomes.unpinned.message, /retained plugins is missing/);
  assert.match(outcomes.promptless.message, /retained prompt is missing/);
  assert.match(outcomes.misplaced.message, /recorded Vibe home is not an isolation home/);
  assert.equal(released, 'resume');
});

for (const mode of ['journal', 'callback', 'frozen-callback', 'non-error-callback']) {
  test('post-exit failures retain known job proof and usage: ' + mode, async t => {
    // Arrange
    const f = fixture(t);
    const calls = [];
    const runner = options => {
      calls.push(options.host);
      if (options.host !== 'vibe') return agent(options);
      const onSession = () => {
        if (mode === 'non-error-callback') throw 'Fixture post-exit callback failed';
        const error = new Error('Fixture post-exit callback failed');
        throw mode === 'frozen-callback' ? Object.freeze(error) : error;
      };
      return launchedVibe({ ...options, ...(mode === 'journal' ? {} : { onSession }) }, '3.2.1', { generationsFile: mode === 'journal' });
    };

    // Act
    const result = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'An unusable Vibe attempt may use permitted Sol fallback' } }, { runAgent: runner });

    // Assert
    assert.deepEqual(calls, ['vibe', 'codex']);
    assert.equal(result.receipt.host, 'codex');
    assert.equal(result.receipt.attempts[0].status, 'failed');
    assert.equal(result.receipt.attempts[0].tokens, 4321);
    assert.equal(f.store.read().workers.at(-1).status, 'complete');
  });
}

test('post-exit failures never invent missing job proof', async t => {
  // Arrange and Act
  const { error } = await launch(t, { control: { generationsFile: true } });

  // Assert
  assert.equal(error.code, 'ENOTDIR');
  assert.equal(error.descendantsReclaimed, null);
  assert.equal(error.tokens, 4321);
});

test('the CLI Vibe preflight rejects a supported version change before accepting an assessment', async t => {
  // Arrange
  const f = fixture(t, { version: '3.2.1' });
  const runAtNewVersion = options => launchedVibe(options, '3.2.2');

  // Act
  const failure = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { runAgent: runAtNewVersion }).then(() => null, error => error);

  // Assert
  assert.equal(failure?.code, 'unusable-review');
  assert.match(failure.message, /version/);
  assert.match(failure.message, /3[.]2[.]1/);
  assert.match(failure.message, /3[.]2[.]2/);
});

test('Vibe preflight observations fail closed when absent or malformed and accept an unchanged version', async t => {
  // Arrange
  const invalid = [null, {}, [], '3.2.1', { version: null }, { version: 'not-a-version' }, { version: '2.9.0' }];

  // Act
  const refused = [];
  for (const preflight of invalid) refused.push(await launch(t, { preflight }));
  refused.push(await launch(t, { installed: null, preflight: { version: '3.2.1' } }));
  refused.push(await launch(t, { installed: '2.9.0', preflight: { version: '3.2.1' } }));
  const unchanged = await launch(t, { preflight: { version: '3.2.1' } });
  const changedAtLaunch = await launch(t, { installed: '3.2.2', preflight: { version: '3.2.1' }, control: { vibeVersion: '3.2.1' } });
  const changedInExport = await launch(t, { preflight: { version: '3.2.1' }, control: { vibeVersion: '3.2.2' } });

  // Assert
  for (const result of refused) {
    assert.equal(result.error?.code, 'unusable-review');
    assert.equal(result.invocation, null);
  }
  assert.equal(unchanged.result.status, 'complete');
  assert.equal(changedAtLaunch.error?.code, 'unusable-review');
  assert.match(changedAtLaunch.error.message, /3[.]2[.]2/);
  assert.equal(changedInExport.error?.code, 'unusable-review');
});

test('CLI Vibe preflight observations retain filtered and repeated candidate positions', async t => {
  // Arrange
  const filtered = fixture(t);
  const repeated = fixture(t);
  let observations = 0;
  const fallback = options => {
    if (options.host === 'claude') throw Object.assign(new Error('Fixture host unavailable'), { code: 'unusable-review' });
    return launchedVibe(options, '3.2.1');
  };

  // Act
  const afterFiltering = await filtered.act({ action: 'dispatch', review: { ...filtered.base, kind: 'code', candidates: [{ ...GLM, model: 'glm-5-4' }, OPUS, GLM], substitutionReason: 'Drop the unknown model and use GLM when the fixture Opus host is unavailable' } }, { runAgent: fallback });
  const firstRepeated = await repeated.act({ action: 'dispatch', review: { ...repeated.base, kind: 'code', candidates: [GLM, GLM], substitutionReason: 'Each repeated candidate keeps its own eligibility observation' } }, { readVibeVersion: () => ++observations === 1 ? '3.2.1' : '3.2.2', runAgent: options => launchedVibe(options, '3.2.1') });

  // Assert
  assert.equal(afterFiltering.receipt.host, 'vibe');
  assert.equal(afterFiltering.receipt.vibeVersion, '3.2.1');
  assert.deepEqual(afterFiltering.receipt.attempts.map(attempt => attempt.host), ['claude', 'vibe']);
  assert.equal(afterFiltering.receipt.ineligible[0].model, 'glm-5-4');
  assert.equal(firstRepeated.receipt.vibeVersion, '3.2.1');
  assert.equal(firstRepeated.receipt.attempts.length, 1);
});

// The fake Vibe's control for the pre-launch check: the refused-credential stop with a clean configuration, edited per case.
function checkControl(root, change = {}) {
  const control = { model: GLM.model, config: cleanConfig(), outcome: 'config_error', error: { message: 'Invalid API key (from env var MISTRAL_API_KEY).', code: 'invalid_api_key' }, usage: { total_tokens: 0 }, exitCode: 1, report: REPORT, ...change };
  const file = path.join(root, '.nightshift', 'runs', 'vibe-check-control.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(control));
}

// Dependencies that run the real recorded pre-launch check, inside the runtime's Windows job, against the fake Vibe.
const REAL_CHECK = { recordedVibeCheck: undefined, vibeExecutable: () => process.execPath, vibeCommandPrefix: [FAKE_VIBE], vibeEnvironment: { ...process.env, MISTRAL_API_KEY: 'fixture-real-key' } };
const checkWorkers = f => f.store.read().workers.filter(worker => worker.action === 'vibe-check');
const isolations = f => fs.readdirSync(path.join(f.root, '.nightshift', 'runs', 'v'));

test('the pre-launch check admits a conforming Vibe candidate through the recorded eligibility path', async t => {
  // Arrange
  const f = fixture(t);
  checkControl(f.root);
  await f.check();
  const calls = [];
  // The check removes its isolation when it ends, so its arguments and agent file are recorded while the isolation still exists.
  const launches = [];
  const runContained = (file, args, options) => {
    launches.push({ args, agent: fs.readFileSync(path.join(options.env.VIBE_HOME, 'agents', 'nightshift-reviewer.toml'), 'utf8') });

    return processes.runContained(file, args, options);
  };

  // Act
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { ...REAL_CHECK, runContained, runAgent: options => agent(options, { calls }) });

  // Assert
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].args.filter((arg, index) => launches[0].args[index - 1] === '--enabled-tools'), ['read_file', 'bash']);
  assert.ok(launches[0].agent.split('\n').includes('enabled_tools = ["read_file", "bash"]'));
  const checks = checkWorkers(f);
  assert.equal(lead.receipt.host, 'vibe');
  assert.equal(lead.receipt.ineligible, undefined);
  assert.equal(calls[0].vibePreflight.version, '3.2.1');
  assert.equal(checks.length, 1);
  assert.deepEqual([checks[0].role, checks[0].status, checks[0].phase, checks[0].terminationEvidence.descendantsReclaimed, checks[0].evidence], ['operation', 'complete', 'terminated', true, 'Passed on Vibe 3.2.1']);
  assert.equal(f.store.read().dispatches, 1);
  assert.deepEqual(isolations(f), []);
});

test('a second Vibe dispatch from the same revision starts while the check of the first one runs', async t => {
  // Arrange: the first dispatch waits inside its pre-launch check until the second one has finished.
  const f = fixture(t);
  checkControl(f.root);
  await f.check();
  const { revision } = f.store.read();
  const start = (kind, dependencies) => f.act({ action: 'dispatch', revision, review: { ...f.base, kind, candidates: [GLM] } }, { ...REAL_CHECK, runAgent: options => agent(options), ...dependencies });
  let release;
  let entered;
  const held = new Promise(resolve => { release = resolve; });
  const reserved = new Promise(resolve => { entered = resolve; });
  const first = start('code', { runContained: async (...launch) => {
    entered();
    await held;

    return processes.runContained(...launch);
  } });

  // Act
  await Promise.race([reserved, first]);
  let second;
  try {
    second = await start('docs', {});
  } finally { release(); }
  const reports = [await first, second].map(result => result.receipt);

  // Assert
  assert.deepEqual(reports.map(({ status, host }) => [status, host]), [['complete', 'vibe'], ['complete', 'vibe']]);
  assert.deepEqual(checkWorkers(f).map(worker => worker.status), ['complete', 'complete']);
});

test('a dispatch registers although the Vibe check of another dispatch ended just before', async t => {
  // Arrange: the docs dispatch has read the run when the check of the code dispatch ends.
  const f = fixture(t);
  checkControl(f.root);
  await f.check();
  let release;
  let entered;
  const held = new Promise(resolve => { release = resolve; });
  const reserved = new Promise(resolve => { entered = resolve; });
  const checking = f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { ...REAL_CHECK, runAgent: options => agent(options), runContained: async (...launch) => {
    entered();
    await held;

    return processes.runContained(...launch);
  } });
  await Promise.race([reserved, checking]);
  const check = Object.assign(async () => {
    release();
    while (checkWorkers(f)[0].status !== 'complete') await new Promise(resolve => { setTimeout(resolve, 20); });

    return { version: '3.2.1', uncompared: [] };
  }, { ran: false });

  // Act
  const registered = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'docs', candidates: [GLM] } }, { ...REAL_CHECK, recordedVibeCheck: () => check, runAgent: options => agent(options) });
  await checking;

  // Assert
  assert.equal(registered.receipt.status, 'complete');
});

test('the result of a Vibe check is recorded when another dispatch writes the run at the same moment', async t => {
  // Arrange: another dispatch's write lands between the check's read and its own write, once.
  const f = fixture(t);
  checkControl(f.root);
  await f.check();
  const overtaken = store => new Proxy(store, { get(target, name) {
    const value = Reflect.get(target, name);
    if (typeof value !== 'function') return value;
    if (name !== 'update') return value.bind(target);

    return (owner, revision, kind, change) => {
      const checking = target.read().workers.find(worker => worker.action === 'vibe-check' && worker.status === 'running');
      if (checking && !target.read().overtaken) target.update(owner, revision, 'dispatch-finished', state => { state.overtaken = true; });

      return target.update(owner, revision, kind, change);
    };
  } });
  const { recordedCheck } = require('../internal/runtime/vibe-check');

  // Act
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM] } }, { ...REAL_CHECK, recordedVibeCheck: (store, ...rest) => recordedCheck(overtaken(store), ...rest), runAgent: options => agent(options) });

  // Assert
  assert.equal(f.store.read().overtaken, true);
  assert.equal(lead.receipt.status, 'complete');
  assert.deepEqual(checkWorkers(f).map(worker => worker.status), ['complete']);
});

test('a skeptic dispatch compares a finding\'s baseline again after a Vibe pre-launch check during which its file changed', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const raised = { ...finding('edited'), surfaces: [{ path: 'subject.txt', location: '', evidence: 'subject.txt shows it' }] };
  const lead = await f.dispatch({ kind: 'code', candidates: [SOL] }, { findings: [raised] });
  await f.act({ action: 'review', receipt: f.receipt(lead) });
  const recorded = f.task().findings.find(item => item.localId === 'edited');
  checkControl(f.root);
  // The edit lands while the recorded pre-launch check runs, after the dispatch's first comparison.
  const runContained = (file, args, options) => {
    fs.writeFileSync(path.join(f.root, 'subject.txt'), 'edited during the check\r\n');

    return processes.runContained(file, args, options);
  };

  // Act
  const refused = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'skeptic', candidates: [GLM], findings: [recorded] } }, { ...REAL_CHECK, runContained, runAgent: () => assert.fail('no skeptic may start') }).then(() => null, error => error);

  // Assert
  assert.equal(refused?.code, 'raised-inputs-changed');
  assert.match(refused.message, /subject\.txt/);
  assert.equal(f.store.read().workers.filter(worker => worker.role === 'skeptic').length, 0);
});

test('the pre-launch check refuses every outcome but the refused-credential stop, before reservation and under its own code', async t => {
  // Arrange
  const outsidePaths = cleanConfig();
  outsidePaths.outside_workdir = 'allow';
  const cases = [
    ['a differing key', { config: outsidePaths }, /differs from the launcher's at outside_workdir$/],
    ['a missing export', { noExport: true }, /wrote no readable export\.json$/],
    ['a version mismatch', { vibeVersion: '3.2.2' }, /recorded version 3\.2\.2; eligibility read 3\.2\.1$/],
    ['another stop', { outcome: 'finished', error: undefined }, /outcome finished and error code none, not the refused-credential stop$/],
    ['a strict-config stop', { error: { message: 'Config refused because strict_config is on' } }, /outcome config_error and error code none, not the refused-credential stop$/],
    ['usage above zero', { usage: { total_tokens: 12 } }, /usage \{"total_tokens":12\}, not zero$/],
    ['an unexpected exit', { exitCode: 0 }, /exited with code 0, not the refused-credential exit 1$/],
  ];

  // Act and Assert
  for (const [name, change, reason] of cases) {
    const f = fixture(t);
    checkControl(f.root, change);
    await f.check();
    const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runAgent: options => agent(options) });
    assert.equal(lead.receipt.host, 'codex', name);
    assert.equal(lead.receipt.ineligible.length, 1, name);
    assert.deepEqual([lead.receipt.ineligible[0].model, lead.receipt.ineligible[0].code], [GLM.model, 'vibe-configuration-refused'], name);
    assert.match(lead.receipt.ineligible[0].reason, reason, name);
    assert.deepEqual(checkWorkers(f).map(worker => [worker.status, worker.terminationEvidence.descendantsReclaimed]), [['complete', true]], name);
    assert.equal(f.store.read().dispatches, 1, name);
    assert.deepEqual(isolations(f), [], name);
  }
  const sole = fixture(t);
  checkControl(sole.root, { config: outsidePaths });
  const refused = await sole.act({ action: 'dispatch', review: { ...sole.base, kind: 'code', candidates: [GLM] } }, { ...REAL_CHECK, runAgent: () => assert.fail('no reviewer may start') }).then(() => null, error => error);
  assert.equal(refused.code, 'vibe-configuration-refused');
  assert.match(refused.message, /outside_workdir/);
  assert.deepEqual(sole.store.read().workers.map(worker => worker.role), ['operation']);
  assert.equal(sole.store.read().dispatches ?? 0, 0);
  // The refusal saves nothing after the check, so the check's own result is the last revision (commitment 9).
  const last = sole.store.history(sole.store.read().id).at(-1);
  assert.equal(last.kind, 'vibe-check-completed');
  assert.deepEqual(last.state.workers.map(worker => [worker.action, worker.status, worker.phase]), [['vibe-check', 'complete', 'terminated']]);
});

test('a pre-launch check without proof that its process tree ended fails the request, starts no fallback and holds resume', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  const launches = [];
  const runContained = async (file, args, options) => {
    launches.push({ file, args, env: options.env });
    options.onPrepared({ runnerPid: 4242 });
    options.onStarted({ pid: 4243, runnerPid: 4242, contained: true });
    options.onFinished({ descendantsReclaimed: false, code: null });
    throw Object.assign(new Error('Guarded operation descendants could not be reconciled'), { code: 'operation-termination-unverified' });
  };
  const calls = [];

  // Act
  const error = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runContained, runAgent: options => agent(options, { calls }) }).then(() => null, caught => caught);
  // A later dispatch still runs and the run it reports keeps the unverified check; completion, like resume, waits for its reconciliation.
  const later = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [SOL] } }, { runAgent: options => agent(options) });
  const settled = structuredClone(f.store.read());
  for (const task of settled.tasks) task.status = 'complete';
  const completion = (() => { try { transition(settled, { action: 'complete' }); return null; } catch (caught) { return caught; } })();
  await f.act({ action: 'stop', kind: 'user-stop', reason: 'Fixture stop after the unverified check' });
  const resume = await f.act({ action: 'resume', authority: 'Fixture resumption' }).then(() => null, caught => caught);

  // Assert
  assert.equal(error.code, 'termination-unverified');
  assert.match(error.message, /its isolation stays at \.nightshift\/runs\/v\/[0-9a-f]{8}, and no other candidate was started$/);
  assert.deepEqual(calls, []);
  const workers = f.store.read().workers;
  // The failed request registered no reviewer; the only reviewer is the later Sol dispatch's.
  assert.deepEqual(workers.filter(worker => worker.role !== 'operation' || worker.action === 'vibe-check').map(worker => [worker.role, worker.action, worker.status, worker.host]), [['operation', 'vibe-check', 'unverified', undefined], ['reviewer', undefined, 'complete', 'codex']]);
  assert.equal(workers.find(worker => worker.action === 'vibe-check').isolation, error.message.match(/\.nightshift\/runs\/v\/[0-9a-f]{8}/)[0]);
  // The unverified end is a revision of its own, not progress that the later dispatch's save absorbs.
  const ended = f.store.history(f.store.read().id).filter(entry => entry.kind === 'vibe-check-failed');
  assert.deepEqual(ended.map(entry => entry.state.workers.find(worker => worker.action === 'vibe-check').status), ['unverified']);
  assert.equal(isolations(f).length, 1);
  assert.equal(resume.code, 'active-workers');
  assert.equal(later.receipt.host, 'codex');
  assert.deepEqual(obligationBrief(f.store.read()).workers.filter(worker => worker.action === 'vibe-check').map(worker => worker.status), ['unverified']);
  assert.equal(completion.code, 'active-workers');
  // The check carries an invalid key in place of the inherited credential, and runs the reviewer agent headless.
  assert.equal(launches.length, 1);
  assert.equal(launches[0].env.MISTRAL_API_KEY, require('../internal/runtime/vibe-check').INVALID_KEY);
  assert.deepEqual(launches[0].args.slice(0, 2), [FAKE_VIBE, '--workdir']);
  assert.ok(launches[0].args.includes('--agent') && launches[0].args.includes('--output-dir'));
});

test('a pre-launch check settles its record and removes its isolation when another writer changes the run while it runs', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  // A hook observation or a background dispatch's progress can write the run while Vibe starts; the fake export is missing, so the
  // check refuses the candidate and Sol stands in.
  const runContained = async (file, args, options) => {
    options.onPrepared({ runnerPid: 4242 });
    f.store.update(actor, f.store.read().revision, 'dispatch-progress', () => {});
    options.onStarted({ pid: 4243, runnerPid: 4242, contained: true });
    f.store.update(actor, f.store.read().revision, 'dispatch-progress', () => {});
    options.onFinished({ descendantsReclaimed: true, code: 1 });
    return { code: 1, stdout: '', stderr: '', descendantsReclaimed: true };
  };

  // Act
  const lead = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runContained, runAgent: options => agent(options) });

  // Assert
  assert.equal(lead.receipt.host, 'codex');
  assert.equal(lead.receipt.ineligible[0].code, 'vibe-configuration-refused');
  assert.match(lead.receipt.ineligible[0].reason, /wrote no readable export\.json$/);
  assert.deepEqual(checkWorkers(f).map(worker => worker.status), ['complete']);
  assert.deepEqual(isolations(f), []);
});

test('a dispatch whose run changes in conflict with it during the pre-launch check is refused and starts no reviewer', async t => {
  // Arrange
  const f = fixture(t);
  await f.check();
  // The run is stopped while Vibe starts; the fake export is missing, so the check refuses the candidate and only Sol remains.
  const runContained = async (file, args, options) => {
    options.onPrepared({ runnerPid: 4242 });
    f.store.update(actor, f.store.read().revision, 'stop', state => { state.status = 'stopped'; state.stop = { kind: 'user-stop', reason: 'Fixture stop during the check' }; });
    options.onFinished({ descendantsReclaimed: true, code: 1 });
    return { code: 1, stdout: '', stderr: '', descendantsReclaimed: true };
  };
  const calls = [];

  // Act
  const error = await f.act({ action: 'dispatch', review: { ...f.base, kind: 'code', candidates: [GLM, SOL], substitutionReason: 'Sol stands in when the Vibe check refuses' } }, { ...REAL_CHECK, runContained, runAgent: options => agent(options, { calls }) }).then(() => null, caught => caught);

  // Assert
  assert.equal(error?.code, 'run-stopped');
  assert.deepEqual(calls, []);
  assert.deepEqual(f.store.read().workers.filter(worker => worker.role !== 'operation' || worker.action === 'vibe-check').map(worker => [worker.role, worker.status]), [['operation', 'complete']]);
  assert.deepEqual(isolations(f), []);
});
