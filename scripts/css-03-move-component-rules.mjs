/* eslint-disable security/detect-non-literal-fs-filename -- paths are the renderer's stylesheets and components, named below */
// css-03's one-off codemod: moves every component rule out of renderer/app/globals.css into a
// stylesheet beside the component that owns its class, and makes that component import it.
//   node scripts/css-03-move-component-rules.mjs   (already run; kept as the record of the move)
// A rule is copied as it is written (comments above it included), never rewritten. The one
// exception is a selector list whose selectors belong to different components: it becomes one
// rule per component, each with the selectors that are its own and the same declarations.
// Rules keep their order within each new stylesheet. What stays in globals.css: :root, rules
// whose selectors name only elements, and every @media (tokens and reduced motion).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const DIR = 'renderer/app';
const GLOBALS = `${DIR}/globals.css`;

/**
 * The component that owns each class a rule can be rooted at.
 * @type {Record<string, string[]>}
 */
const OWNER = {
  'page.tsx': ['shell'],
  'Sidebar.tsx': ['sidebar', 'brand', 'nav-list', 'nav-foot', 'nav-item'],
  'SettingsScreen.tsx': [
    'key-form',
    'key-row',
    'key-msg',
    'key-saved',
    'key-facts',
    'key-held',
    'key-actions',
    'key-confirm-actions',
    'danger-text',
    'key-confirm',
  ],
  'VoiceSection.tsx': ['voice-row', 'voice-title'],
  'HomeScreen.tsx': ['composer', 'composer-foot', 'count', 'questions'],
  'MicButton.tsx': ['mic', 'mic-button', 'mic-notice'],
  'HoldToTalk.tsx': ['hold-to-talk'],
  'KeyGate.tsx': ['key-gate', 'key-gate-icon'],
  'SessionScreen.tsx': [
    'back',
    'pinned',
    'pinned-question',
    'thread',
    'message',
    'message-text',
    'markdown',
    'stop',
    'retry',
  ],
  'NotesScreen.tsx': ['notes-list'],
  'UsageSection.tsx': ['usage', 'usage-row'],
  'AgentsScreen.tsx': ['agents', 'agent-list', 'agent-editor'],
  'Attachments.tsx': ['attachment', 'attachment-pending'],
};
/** @type {Map<string, string>} */
const ownerOf = new Map();
for (const [file, classes] of Object.entries(OWNER)) for (const c of classes) ownerOf.set(c, file);

/**
 * Splits on `sep` outside quotes, brackets and parentheses.
 * @param {string} text
 * @param {string} sep a single character
 */
function splitTop(text, sep) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  /** @type {string | undefined} */
  let quote;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quote !== undefined) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (c === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * The file's top-level statements as slices of its text: each is the comments and blank lines
 * above a statement, its prelude, and its block through the closing brace.
 * @param {string} text
 */
function statements(text) {
  /** @type {{ lead: string, prelude: string, block: string }[]} */
  const out = [];
  let i = 0;
  let start = 0;
  while (i < text.length) {
    // Skip whitespace and comments: they belong to the statement that follows.
    if (/\s/.test(text.charAt(i))) {
      i += 1;
      continue;
    }
    if (text.startsWith('/*', i)) {
      i = text.indexOf('*/', i) + 2;
      continue;
    }
    const preludeStart = i;
    const open = text.indexOf('{', i);
    if (open === -1) throw new Error(`no block after offset ${String(i)}`);
    let depth = 1;
    let j = open + 1;
    while (depth > 0) {
      const c = text.charAt(j);
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      else if (c === '') throw new Error('unbalanced braces');
      j += 1;
    }
    out.push({
      lead: text.slice(start, preludeStart),
      prelude: text.slice(preludeStart, open).trim(),
      block: text.slice(open, j),
    });
    i = j;
    start = j;
  }
  return { list: out, tail: text.slice(start) };
}

/**
 * The class a selector is rooted at: the first class of its first compound selector, or ''.
 * @param {string} selector
 */
function rootClass(selector) {
  const first = splitTop(selector.trim(), ' ')[0] ?? '';
  const outside = first.replace(/\([^)]*\)/g, '()').replace(/\[[^\]]*\]/g, '[]');
  return /\.(-?[_a-zA-Z][\w-]*)/.exec(outside)?.[1] ?? '';
}

const source = readFileSync(GLOBALS, 'utf8');
const { list, tail } = statements(source);
/** @type {string[]} */
const kept = [];
/** @type {Map<string, string[]>} component file -> the rules moved to its stylesheet */
const moved = new Map();
for (const s of list) {
  const selectors = splitTop(s.prelude, ',').map((x) => x.trim());
  const roots = selectors.map(rootClass);
  if (s.prelude.startsWith('@') || roots.every((r) => r === '')) {
    kept.push(s.lead + s.prelude + ' ' + s.block);
    continue;
  }
  /** @type {Map<string, string[]>} owner -> its selectors of this rule, in order */
  const byOwner = new Map();
  for (const [i, selector] of selectors.entries()) {
    const owner = ownerOf.get(roots.at(i) ?? '');
    if (owner === undefined) throw new Error(`no owner for ${selector} (rule ${s.prelude})`);
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), selector]);
  }
  // The comments above a rule go with its first owner.
  let lead = s.lead.replace(/^\n+/, '');
  for (const [owner, own] of byOwner) {
    const prelude = byOwner.size === 1 ? s.prelude : own.join(',\n');
    moved.set(owner, [...(moved.get(owner) ?? []), `${lead}${prelude} ${s.block}`]);
    lead = '';
  }
}

writeFileSync(GLOBALS, kept.join('') + tail);
for (const [component, rules] of moved) {
  const sheet = component.replace(/\.tsx$/, '.css');
  if (existsSync(`${DIR}/${sheet}`)) throw new Error(`${sheet} already exists`);
  writeFileSync(`${DIR}/${sheet}`, `${rules.join('\n')}\n`);
  // The import goes after the component's last import, on a line of its own.
  const tsx = readFileSync(`${DIR}/${component}`, 'utf8');
  const lines = tsx.split('\n');
  let last = -1;
  let inImport = false;
  for (const [n, line] of lines.entries()) {
    if (/^import\b/.test(line)) inImport = true;
    if (inImport && /;\s*$/.test(line)) {
      last = n;
      inImport = false;
    }
  }
  if (last === -1) throw new Error(`${component} has no import to follow`);
  lines.splice(last + 1, 0, `import './${sheet}';`);
  writeFileSync(`${DIR}/${component}`, lines.join('\n'));
  console.log(`${sheet}: ${String(rules.length)} rule(s)`);
}
/* eslint-enable security/detect-non-literal-fs-filename -- end of the disable at the top */
