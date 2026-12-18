'use strict';

// Until the cut lands, the v4 cases fail by design. This check passes only when every v4 case that fails does so on its v4 assertion,
// and when every case named as already passing passes. A setup failure, a crash or a failed fixture guard therefore fails this check.
// A fixture defect that makes a measured step refuse does not: it fails the case's v4 assertion like an intended failure, and only the
// candidate's outcome in that failure's message shows the difference.
// Run it from the repository root: node tests/acceptance/expect-v4-failures.js. The cut deletes it once the v4 cases pass.

const fs = require('node:fs');
const path = require('node:path');
const { run } = require('node:test');

const PREFIX = 'v4 expectation not met:';
const ALREADY = '(3.3.58 already does)';

function messageOf(error) {
  return String(error?.cause?.message ?? error?.message ?? error);
}

async function main() {
  const files = fs.readdirSync(__dirname).filter(name => /^v4-.*[.]test[.]js$/.test(name)).sort().map(name => path.join(__dirname, name));
  const unexpected = [];
  let intended = 0;
  let passed = 0;
  for await (const event of run({ files, concurrency: true })) {
    const data = event.data;
    if (event.type === 'test:pass' && data.details?.type !== 'suite') {
      passed += 1;
      if (!data.name.endsWith(ALREADY)) {
        unexpected.push(`passed although the cut has not landed: ${data.name}`);
      }
    } else if (event.type === 'test:fail' && data.details?.type !== 'suite') {
      const message = messageOf(data.details?.error);
      if (data.name.endsWith(ALREADY)) {
        unexpected.push(`failed although 3.3.58 already behaves so: ${data.name}: ${message}`);
      } else if (message.startsWith(PREFIX)) {
        intended += 1;
      } else {
        unexpected.push(`failed for another reason than its v4 assertion: ${data.name}: ${message}`);
      }
    }
  }
  console.log(`v4 cases: ${intended} fail on their v4 assertion, ${passed} pass.`);
  for (const line of unexpected) {
    console.log(line);
  }
  if (intended === 0 || unexpected.length > 0) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
