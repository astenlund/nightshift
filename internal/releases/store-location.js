'use strict';

const os = require('node:os');
const path = require('node:path');

// The per-user folder that holds Nightshift's local state when no request or host locator names another store. v4 keeps its records
// apart from those of 3.3.x, which stay in the parent folder untouched (.nightshift/specs/store-v4-cut.md, commitment 17).
function defaultStore() { return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Nightshift', 'v4'); }

module.exports = { defaultStore };
