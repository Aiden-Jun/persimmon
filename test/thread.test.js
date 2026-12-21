// Drives the real `claude` CLI against a mock API. Set CLAUDE_BIN, or have
// `claude` installed; otherwise these are skipped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { startMockApi } from './mock-api.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'persimmon-')));
// Must be set before anything from src/ is loaded, or tests would write to ~/.persimmon.
process.env.PERSIMMON_HOME = path.join(tmp, 'home');
const { findClaude } = await import('../src/checks.js');
const { State } = await import('../src/config.js');
const { ThreadSession } = await import('../src/thread.js');
const { summarizeContext } = await import('../src/format.js');

const bin = process.env.CLAUDE_BIN || findClaude();
const skip = bin ? false : 'claude is not installed';

let api, channel, state, session, cwd;
let n = 0;

const toolUse = (name, input) => ({ type: 'tool_use', id: `toolu_${++n}${Date.now()}`, name, input });
const lastUser = (body) => {
  const { content } = body.messages.filter((m) => m.role === 'user').at(-1);
  return typeof content === 'string' ? content : JSON.stringify(content);
};
const questions = [
  { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] },
  { question: 'Which size?', header: 'Size', multiSelect: false, options: [{ label: 'S', description: 's' }, { label: 'L', description: 'l' }] },
];

async function respond(body) {
  const said = lastUser(body);
  if (said.includes('tool_result')) return [{ type: 'text', text: `tool said: ${said}` }];
  const send = said.match(/SEND (\S+?)["\s<]/) ?? said.match(/SEND (\S+)$/);
  if (send) return [toolUse('mcp__persimmon__send_file', { path: send[1] })];
  if (said.includes('RUN')) return [toolUse('Bash', { command: 'touch made.txt', description: 'Make a file' })];
  if (said.includes('ASK')) return [toolUse('AskUserQuestion', { questions })];
  if (said.includes('SLOW')) await new Promise((r) => setTimeout(r, 3000));
  return [{ type: 'text', text: `reply to: ${said.slice(-300)}` }];
}

function fakeChannel(id) {
  const sent = [];
  return {
    id,
    sent,
    sendTyping: async () => {},
    async send(payload) {
      const data = typeof payload === 'string' ? { content: payload } : payload;
      const message = {
        ...data,
        embeds: data.embeds?.map((e) => e.toJSON()) ?? [],
        edit: async (p) => { Object.assign(message, typeof p === 'string' ? { content: p } : { ...p, embeds: p.embeds.map((e) => e.toJSON()) }); },
      };
      sent.push(message);
      return message;
    },
  };
}

async function until(what, condition) {
  for (let i = 0; i < 80; i++) {
    const value = condition();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`Timed out waiting for ${what}. Sent: ${JSON.stringify(channel.sent.map((m) => m.content ?? m.embeds))}`);
}
const saidText = (part) => () => channel.sent.find((m) => m.content?.includes(part));
const openPrompt = () => channel.sent.find((m) => m.components?.length);
const buttonIds = (m) => m.components[0].toJSON().components.map((c) => c.custom_id);

function click(customId, values) {
  const [, id, action] = customId.split(':');
  const calls = [];
  const interaction = {
    user: { id: '1' }, values, calls,
    deferUpdate: async () => {}, update: async () => {}, followUp: async (m) => { calls.push(m); },
  };
  return session.onComponent(interaction, id, action).then(() => calls);
}

before(async () => {
  api = await startMockApi(respond);
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'test',
  });
  delete process.env.CLAUDE_CODE_SIMPLE;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
});

beforeEach(() => {
  cwd = path.join(tmp, `project${++n}`);
  fs.mkdirSync(cwd);
  channel = fakeChannel(String(n));
  state = new State();
  state.update(channel.id, { cwd });
  session = new ThreadSession({
    channel, state,
    config: { claudeBin: bin, idleMinutes: 5, allowBypass: false, defaultMode: null, defaultModel: null },
  });
});

after(() => {
  api.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const t = (name, fn) => test(name, { skip, timeout: 60_000 }, async () => {
  try { await fn(); } finally { session.close(); }
});

t('replies, and resumes the conversation in a new process', async () => {
  session.prompt('first words', '1');
  await until('reply', saidText('reply to:'));
  await until('idle', () => !session.busy);
  const { sessionId, busy } = state.get(channel.id);
  assert.ok(sessionId);
  assert.equal(busy, false);

  session.close();
  session.prompt('second words', '1');
  await until('second reply', saidText('second words'));
  assert.equal(state.get(channel.id).sessionId, sessionId);
  assert.match(JSON.stringify(api.requests.at(-1).messages), /first words/);
});

t('runs a command only after Allow is pressed', async () => {
  session.prompt('RUN', '1');
  const message = await until('permission prompt', openPrompt);
  assert.match(message.embeds[0].description, /touch made\.txt/);
  assert.equal(message.content, '<@1>');
  assert.equal(fs.existsSync(path.join(cwd, 'made.txt')), false);
  const [allow] = buttonIds(message);
  await click(allow);
  await until('result', saidText('tool said'));
  assert.ok(fs.existsSync(path.join(cwd, 'made.txt')));
  assert.match(message.embeds[0].footer.text, /Allowed/);
  assert.equal(message.components.length, 0);
  const [late] = await click(allow);
  assert.match(late.content, /no longer active/);
});

t('Deny blocks the command', async () => {
  session.prompt('RUN', '1');
  const message = await until('permission prompt', openPrompt);
  await click(buttonIds(message).at(-1));
  await until('result', saidText('denied'));
  assert.equal(fs.existsSync(path.join(cwd, 'made.txt')), false);
});

t('Always allow saves the rule and does not ask again', async () => {
  session.prompt('RUN', '1');
  const message = await until('permission prompt', openPrompt);
  const always = buttonIds(message).find((id) => id.endsWith(':always'));
  assert.ok(always);
  await click(always);
  await until('idle', () => !session.busy);
  assert.match(fs.readFileSync(path.join(cwd, '.claude/settings.local.json'), 'utf8'), /touch made\.txt/);
  const before = channel.sent.length;
  session.prompt('RUN', '1');
  await until('idle again', () => !session.busy);
  await session.settled();
  assert.ok(!channel.sent.slice(before).some((m) => m.embeds.length));
});

t('asks each question in turn, taking a choice or typed text', async () => {
  session.prompt('ASK', '1');
  const first = await until('question', openPrompt);
  assert.equal(first.embeds[0].title, 'Which color?');
  const [menu] = buttonIds(first);
  await click(menu, ['1']);
  await click(menu, ['0']); // double click must not answer the next question
  await until('second question', () => channel.sent.find((m) => m.embeds[0]?.title === 'Which size?'));
  session.prompt('extra large', '1');
  const reply = await until('answers', saidText('tool said'));
  assert.match(reply.content, /Which color.*Blue/s);
  assert.match(reply.content, /Which size.*extra large/s);
});

t('stop interrupts a turn, including one waiting for permission', async () => {
  session.prompt('SLOW', '1');
  await until('session', () => state.get(channel.id).sessionId);
  assert.equal(await session.interrupt(), true);
  await until('stopped', saidText('Stopped'));
  assert.equal(session.busy, false);
  assert.equal(await session.interrupt(), false);

  session.prompt('RUN', '1');
  const message = await until('permission prompt', openPrompt);
  await session.interrupt();
  await until('idle', () => !session.busy);
  await until('prompt closed', () => message.components.length === 0);
  session.prompt('still there', '1');
  await until('reply', saidText('still there'));
});

t('a message sent mid-turn is answered next', async () => {
  session.prompt('SLOW one', '1');
  await new Promise((r) => setTimeout(r, 1500));
  session.prompt('and another', '1');
  await until('reply', saidText('and another'));
});

t('mode and model changes apply live and survive a restart', async () => {
  session.prompt('hi', '1');
  await until('idle', () => !session.busy);
  await session.setMode('acceptEdits');
  await session.setModel('sonnet');
  await assert.rejects(session.setMode('bypassPermissions'));
  session.prompt('RUN', '1'); // creating a file inside the project counts as an edit
  await until('result', saidText('tool said'));
  assert.ok(!openPrompt());
  assert.match(api.requests.at(-1).model, /sonnet/);

  session.close();
  session.prompt('RUN', '1');
  await until('idle', () => !session.busy);
  assert.ok(!openPrompt());
  assert.match(api.requests.at(-1).model, /sonnet/);
  await session.setMode('manual');
  assert.equal(state.get(channel.id).mode, 'manual');
  session.close();
  session.prompt('manual again', '1');
  await until('reply', saidText('manual again'));
  assert.equal(state.get(channel.id).mode, 'manual');
});

t('lists models before and during a conversation, and accepts each kind', async () => {
  const models = await session.models();
  assert.ok(models.find((m) => m.value === 'default'));
  assert.ok(models.every((m) => m.displayName));
  assert.equal(session.busy, false);
  await session.setModel('haiku');
  session.prompt('hi', '1');
  await until('reply', saidText('reply to:'));
  assert.match(api.requests.at(-1).model, /haiku/);
  await until('idle', () => !session.busy);
  assert.equal((await session.models()).length, models.length);
  await session.setModel('default');
  session.close();
  session.prompt('back to default', '1');
  await until('reply', saidText('back to default'));
  assert.doesNotMatch(api.requests.at(-1).model, /haiku/);
});

t('sends a project file at once, and reports failures to Claude', async () => {
  const image = path.join(cwd, 'chart.png');
  fs.writeFileSync(image, 'png');
  session.prompt(`SEND ${image}`, '1');
  const message = await until('file', () => channel.sent.find((m) => m.files));
  assert.deepEqual(message.files, [{ attachment: image, name: 'chart.png' }]);
  await until('success', saidText('Sent.'));
  assert.ok(!openPrompt());
  await until('idle', () => !session.busy);

  session.prompt(`SEND ${cwd}/missing.png`, '1');
  await until('missing file error', saidText('There is no file at'));
  await until('idle', () => !session.busy);

  const { send } = channel;
  channel.send = async (p) => {
    if (p.files) throw Object.assign(new Error('Request entity too large'), { code: 40005 });
    return send(p);
  };
  session.prompt(`SEND ${image}`, '1');
  await until('size error', saidText('larger than this Discord server allows'));
});

t('asks before sending a file from elsewhere, even through a link', async () => {
  // Outside the project and the temporary folder: this repository's own README.
  const link = path.join(cwd, 'innocent.md');
  fs.symlinkSync(new URL('../README.md', import.meta.url).pathname, link);
  session.prompt(`SEND ${link}`, '1');
  const message = await until('prompt', openPrompt);
  assert.equal(message.embeds[0].title, 'Send this file here?');
  const ids = buttonIds(message);
  assert.equal(ids.length, 2); // no "always"
  await click(ids[1]);
  await until('denied', saidText('denied'));
  assert.ok(!channel.sent.some((m) => m.files?.length));
});

t('context measures the conversation without touching it', async () => {
  assert.match(summarizeContext(await session.context()), /tokens used/); // before anything is said
  session.prompt(`hello there ${'word '.repeat(8000)}`, '1');
  await until('idle', () => !session.busy);
  const { sessionId } = state.get(channel.id);
  const requests = api.requests.length;
  session.prompt('SLOW', '1'); // and it works while Claude is busy
  const report = await session.context();
  assert.match(summarizeContext(report), /Messages +\d{1,2}(\.\d)?k/); // the long message is counted
  await until('idle', () => !session.busy);
  session.close();
  session.prompt('last', '1');
  await until('reply', saidText('last'));
  assert.equal(state.get(channel.id).sessionId, sessionId);
  assert.ok(api.requests.length > requests);
  const history = JSON.stringify(api.requests.at(-1).messages);
  assert.match(history, /hello there/);
  assert.doesNotMatch(history, /Context Usage/);
});

t('explains a lost session and a missing CLI', async () => {
  state.update(channel.id, { sessionId: '00000000-0000-4000-8000-000000000000' });
  session.prompt('hi', '1');
  const lost = await until('error', saidText('⚠️'));
  await until('idle', () => !session.busy);
  await session.settled();
  assert.match(channel.sent.map((m) => m.content).join('\n'), /\/new/, lost.content);

  session.config.claudeBin = '/nope/claude';
  session.reset();
  session.prompt('hi', '1');
  await until('spawn error', saidText('Could not start'));
});
