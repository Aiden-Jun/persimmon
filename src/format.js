import path from 'node:path';

const LIMIT = 2000;

// Discord doesn't render Markdown tables, so show them monospaced.
function fenceTables(text) {
  const out = [];
  let inFence = false;
  let inTable = false;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const isRow = !inFence && /^\s*\|.*\|\s*$/.test(line);
    if (isRow && !inTable && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      out.push('```');
      inTable = true;
    } else if (!isRow && inTable) {
      out.push('```');
      inTable = false;
    }
    out.push(line);
  });
  if (inTable) out.push('```');
  return out.join('\n');
}

/** Split text into Discord-sized messages, keeping code fences intact. */
export function toMessages(text, limit = LIMIT) {
  const room = limit - 40; // for a closing fence and a reopened one
  const messages = [];
  let current = '';
  let fence = null; // the line that opened the code block we're inside

  const flush = () => {
    if (current.trim() && current !== fence) messages.push(fence ? `${current}\n\`\`\`` : current);
    current = fence ?? '';
  };
  const add = (line) => {
    if (current && current.length + 1 + line.length > room) flush();
    current = current ? `${current}\n${line}` : line;
  };

  for (const line of fenceTables(text.trim()).split('\n')) {
    let rest = line;
    while (rest.length > room - 40) {
      const space = rest.lastIndexOf(' ', room - 40);
      const cut = space > room / 2 ? space : room - 40;
      add(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    add(rest);
    if (/^\s*```/.test(line)) fence = fence ? null : line.trim().slice(0, 30);
  }
  if (current.trim() && current !== fence) messages.push(current);
  return messages;
}

export const truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function codeBlock(text, lang = '') {
  return `\`\`\`${lang}\n${text.replaceAll('```', '`\u200b``')}\n\`\`\``;
}

const inline = (text) => `\`${truncate(String(text).replace(/\s+/g, ' ').replaceAll('`', "'"), 120)}\``;

const relative = (file, cwd) => {
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') ? rel : file;
};

/** One short line saying what a tool call is doing. */
export function describeTool({ name, input = {} }, cwd) {
  const file = input.file_path ?? input.notebook_path;
  if (file) return `${name} ${inline(relative(file, cwd))}`;
  const detail = input.command ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.skill;
  return detail ? `${name} ${inline(detail)}` : name;
}

/** What the user must see before approving: {text, lang}, never shortened here. */
export function permissionBody(tool, input, cwd) {
  const prefix = (sign, text) => text.split('\n').map((l) => `${sign} ${l}`).join('\n');
  const file = input.file_path && relative(input.file_path, cwd);
  if (tool === 'ExitPlanMode' && input.plan) return { text: input.plan, lang: null };
  if (tool === 'Bash') return { text: input.command, lang: 'bash' };
  if (tool === 'Edit') {
    const all = input.replace_all ? ' (every occurrence)' : '';
    return { text: `${file}${all}\n${prefix('-', input.old_string)}\n${prefix('+', input.new_string)}`, lang: 'diff' };
  }
  if (tool === 'Write') return { text: `${file}\n${prefix('+', input.content)}`, lang: 'diff' };
  return { text: JSON.stringify(input, null, 2), lang: 'json' };
}

/**
 * The "don't ask again" option for a prompt, if Claude Code offered one:
 * a saved allow rule, or else accepting edits for the session.
 */
export function rememberOption(suggestions) {
  const rules = suggestions.filter((s) => s.type === 'addRules' && s.behavior === 'allow');
  if (rules.length) {
    const names = rules
      .flatMap((s) => s.rules)
      .map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
    return { label: 'Always allow', detail: `Always allow saves: ${names.map(inline).join(', ')}`, updates: rules };
  }
  const mode = suggestions.find((s) => s.type === 'setMode' && s.mode === 'acceptEdits');
  return mode && { label: 'Accept all edits', detail: '', updates: [mode] };
}

/** Boil Claude Code's /context report down to how full it is, and with what. */
export function summarizeContext(report) {
  const total = report.match(/\*\*Tokens:\*\*\s*(\S+)\s*\/\s*(\S+)\s*\((\d+(?:\.\d+)?)%\)/);
  if (!total) return truncate(report.trim(), 1900); // the format changed; show it as it is
  const [, used, max, percent] = total;
  const filled = Math.min(20, Math.round(Number(percent) / 5));
  const byCategory = report.split(/^### /m).find((s) => s.startsWith('Estimated usage')) ?? '';
  const rows = [...byCategory.matchAll(/^\|\s*([^|]+?)\s*\|\s*([\d.]+[km]?)\s*\|\s*([\d.]+%)\s*\|$/gim)]
    .map((m) => m.slice(1))
    .filter(([name]) => !name.includes('(deferred)')); // not loaded, so not using space
  const width = Math.max(0, ...rows.map(([name]) => name.length));
  const table = rows.map(([name, tokens, share]) => `${name.padEnd(width)} ${tokens.padStart(7)} ${share.padStart(6)}`);
  return [
    `**Context: ${used} of ${max} tokens used (${percent}%)**`,
    `\`${'█'.repeat(filled)}${'░'.repeat(20 - filled)}\``,
    ...(table.length ? [codeBlock(table.join('\n'))] : []),
    '-# `/cli compact` summarizes the conversation to free space. `/new` starts over.',
  ].join('\n');
}
