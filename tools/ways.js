#!/usr/bin/env node
'use strict';
// Prints the names and types of top-level fields and each condition with its complete ways.
// Printing each way in full keeps bindings such as review.relevance visible.

const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.basename(process.argv[1] || 'ways.js', '.js');
const BYTE_ORDER_MARK = 0xfeff;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

function formatConditions(conditions, lines) {
  if (!Array.isArray(conditions)) {
    lines.push(`conditions: ${describeType(conditions)}`);
    return;
  }
  lines.push(`conditions: ${conditions.length}`);
  conditions.forEach((condition, index) => {
    if (!isObject(condition)) {
      lines.push(`[${index}] ${JSON.stringify(condition)}`);
      return;
    }
    const { ways, ...rest } = condition;
    lines.push(`[${index}] ${JSON.stringify(rest)}`);
    if (!Array.isArray(ways)) lines.push(`  ways: ${describeType(ways)}`);
    else if (!ways.length) lines.push('  ways: none');
    else ways.forEach((way) => lines.push(`  - ${JSON.stringify(way)}`));
  });
}

function format(result) {
  if (!isObject(result)) return `the result is ${describeType(result)}, not an object\n`;
  const lines = [];
  if (Object.hasOwn(result, 'error')) lines.push(`error: ${JSON.stringify(result)}`);
  const heading = ['id', 'kind', 'revision', 'status'].filter((key) => Object.hasOwn(result, key)).map((key) => `${key} ${JSON.stringify(result[key])}`);
  if (heading.length) lines.push(heading.join(', '));
  lines.push(`fields: ${Object.entries(result).map(([key, value]) => `${key} (${describeType(value)})`).join(', ')}`);
  formatConditions(result.conditions, lines);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write(`usage: node tools/${SCRIPT}.js <saved runtime result .json>\n`);
    return 2;
  }
  let result;
  try {
    let text = fs.readFileSync(argv[0], 'utf8');
    if (text.charCodeAt(0) === BYTE_ORDER_MARK) text = text.slice(1);
    result = JSON.parse(text);
  } catch (error) {
    process.stderr.write(`${SCRIPT}: cannot read ${argv[0]}: ${error.message}\n`);
    return 1;
  }
  process.stdout.write(format(result));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { format, main };
