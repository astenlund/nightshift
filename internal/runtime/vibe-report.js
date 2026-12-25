'use strict';

// Reads a reviewer's report from the entries that Vibe prints, for the launcher and for the admission of a saved receipt alike.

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

module.exports = { finalAssistantText, reportFromEntries, reportText };
