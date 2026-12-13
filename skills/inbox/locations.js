#!/usr/bin/env node
'use strict';

// Remembers where other projects live on this machine, so an agent can file into a project's inbox by name.
// The file sits in Nightshift's per-user store because a path is specific to one machine and one user.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { defaultStore } = require('../../internal/releases/store-location');

const SCRIPT = path.basename(__filename, '.js');
const FILE = 'project-locations.json';
const SCHEMA = 1;

class LocationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function locationsFile(store) { return path.join(store, FILE); }

function readLocations(store) {
  let text;
  try {
    text = fs.readFileSync(locationsFile(store), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new LocationError('unreadable', `${locationsFile(store)} could not be read: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LocationError('unreadable', `${locationsFile(store)} is not valid JSON`);
  }
  const valid = parsed !== null && typeof parsed === 'object' && parsed.schema === SCHEMA && parsed.projects !== null && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
    && Object.values(parsed.projects).every(value => typeof value === 'string');
  if (!valid) throw new LocationError('unreadable', `${locationsFile(store)} is not a schema ${SCHEMA} project location file`);
  return parsed.projects;
}

// A remembered path is usable only while it is still a folder that holds a .nightshift folder.
function projectState(projectPath) {
  try {
    if (!fs.statSync(projectPath).isDirectory()) return 'missing';
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unknown';
  }
  try {
    return fs.statSync(path.join(projectPath, '.nightshift')).isDirectory() ? 'ok' : 'no-nightshift';
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'no-nightshift' : 'unknown';
  }
}

function sameName(a, b) { return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0; }

function lookup(store, name) {
  const projects = readLocations(store);
  const key = Object.keys(projects).find(candidate => sameName(candidate, name.trim()));
  if (key === undefined) return { name, path: null, state: 'unknown-name' };
  return { name: key, path: projects[key], state: projectState(projects[key]) };
}

function list(store) {
  return Object.entries(readLocations(store)).map(([name, projectPath]) => ({ name, path: projectPath, state: projectState(projectPath) }));
}

function remember(store, name, projectPath) {
  if (typeof name !== 'string' || name.trim() === '') throw new LocationError('invalid-name', 'A project name is required');
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) throw new LocationError('invalid-path', 'The project path must be absolute');
  const resolved = path.resolve(projectPath);
  const state = projectState(resolved);
  if (state !== 'ok') throw new LocationError(state, `${resolved} is not a folder that holds a .nightshift folder (${state})`);
  const key = name.trim();
  const projects = readLocations(store);
  // Every entry under the same name in another letter case goes, so the store keeps one entry per name.
  const previous = Object.keys(projects).filter(candidate => sameName(candidate, key));
  for (const candidate of previous) delete projects[candidate];
  projects[key] = resolved;
  fs.mkdirSync(store, { recursive: true });
  // Write a sibling file and rename it over the old one, so an interrupted write never leaves a partial file.
  const temporary = path.join(store, `${FILE}.${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify({ schema: SCHEMA, projects }, null, 2) + '\n', { flag: 'wx' });
  try {
    fs.renameSync(temporary, locationsFile(store));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return { name: key, path: resolved, state, replaced: previous[0] ?? null };
}

function main(argv, store = defaultStore()) {
  const [command, ...rest] = argv;
  if (command === 'get' && rest.length === 1) return lookup(store, rest[0]);
  if (command === 'list' && rest.length === 0) return list(store);
  if (command === 'set' && rest.length === 2) return remember(store, rest[0], rest[1]);
  throw new LocationError('usage', `Usage: ${SCRIPT} get <name> | list | set <name> <absolute path>`);
}

if (require.main === module) {
  try {
    process.stdout.write(JSON.stringify(main(process.argv.slice(2)), null, 2) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.code ?? 'failed', message: error.message }, null, 2) + '\n');
    process.exitCode = 1;
  }
}

module.exports = { FILE, LocationError, list, lookup, main, projectState, readLocations, remember };
