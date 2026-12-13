'use strict';

const os = require('node:os');
const path = require('node:path');

// The per-user folder that holds Nightshift's local state when no request or host locator names another store.
function defaultStore() { return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Nightshift'); }

module.exports = { defaultStore };
