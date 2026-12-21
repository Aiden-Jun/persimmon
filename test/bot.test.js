// Runs the whole bot against a mock Discord: the real discord.js, with its REST
// and gateway connections pointed at a local server, and a stub `claude`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(require.resolve('@discordjs/ws'))('ws');

const [BOT, OWNER, STRANGER, GUILD, CHANNEL] = ['100', '200', '201', '300', '400'].map((n) => `${n}000000000000000`);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'persimmon-')));
const root = path.join(tmp, 'projects');
const calls = []; // REST calls the bot made
let server, wss, socket, bot, port, output = '';
let seq = 0;
let ids = 0;

const snowflake = () => String((BigInt(Date.now() - 1420070400000) << 22n) + BigInt(++ids));
const user = (id, extra) => ({ id, username: `u${id}`, discriminator: '0', avatar: null, ...extra });
const threadData = (id, owner) => ({
  id, guild_id: GUILD, parent_id: CHANNEL, owner_id: owner, type: 11, name: 'chat', member_count: 1, message_count: 0,
  thread_metadata: { archived: false, auto_archive_duration: 60, archive_timestamp: new Date().toISOString(), locked: false },
});
const dispatch = (t, d) => socket.send(JSON.stringify({ op: 0, t, s: ++seq, d }));

const createThread = (owner) => {
  const id = snowflake();
  dispatch('THREAD_CREATE', { ...threadData(id, owner), newly_created: true });
  return id;
};
const say = (channel_id, author, content, extra = {}) => dispatch('MESSAGE_CREATE', {
  id: snowflake(), channel_id, guild_id: GUILD, author: user(author), content, type: 0, timestamp: new Date().toISOString(),
  edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], pinned: false, ...extra,
});
const interact = (channel_id, author, type, data, extra = {}) => dispatch('INTERACTION_CREATE', {
  id: snowflake(), application_id: BOT, type, token: 'itoken', version: 1, guild_id: GUILD, channel_id,
  channel: threadData(channel_id, OWNER), locale: 'en-US', entitlements: [], authorizing_integration_owners: {}, app_permissions: '0',
  member: { user: user(author), roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, permissions: '0', flags: 0 }, data, ...extra,
});
const command = (channel, author, name, options = []) =>
  interact(channel, author, 2, { id: '1', name, type: 1, options: options.map(([n, value]) => ({ name: n, type: typeof value === 'boolean' ? 5 : 3, value })) });

const pick = (channel, customId, value, components) =>
  interact(channel, OWNER, 3, { custom_id: customId, component_type: 3, values: [value] }, {
    message: { id: snowflake(), channel_id: channel, author: user(BOT, { bot: true }), content: '', timestamp: new Date().toISOString(), embeds: [], attachments: [], mentions: [], mention_roles: [], type: 0, components },
  });

const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`Timed out waiting for ${what}\n${output}\n${calls.map((c) => `${c.method} ${c.url} ${c.raw}`).join('\n')}`);
};
const sentTo = (thread) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/channels/${thread}/messages`)).map((c) => c.body);
const replies = () => calls.filter((c) => /\/interactions\/|\/webhooks\//.test(c.url)).map((c) => c.raw);

function startBotProcess() {
  // Redirect discord.js before the bot is loaded.
  const boot = `
    const { DefaultRestOptions } = await import(${JSON.stringify(require.resolve('@discordjs/rest'))});
    DefaultRestOptions.api = 'http://127.0.0.1:${port}/api';
    process.argv.splice(1, 0, 'persimmon');
    process.argv[2] = 'start';
    await import(${JSON.stringify(fileURLToPath(new URL('../bin/persimmon.js', import.meta.url)))});`;
  bot = spawn(process.execPath, ['--input-type=module', '-e', boot], { env: { ...process.env, PERSIMMON_HOME: path.join(tmp, 'home') } });
  bot.stdout.on('data', (d) => { output += d; });
  bot.stderr.on('data', (d) => { output += d; });
}

before(async () => {
  for (const name of ['api', 'web']) fs.mkdirSync(path.join(root, name), { recursive: true });
  // Stub CLI: echoes the prompt and where it ran. "HANG" never finishes.
  const claude = path.join(tmp, 'claude');
  fs.writeFileSync(claude, `#!${process.execPath}
const rl = require('readline').createInterface({ input: process.stdin });
const models = [{ value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus 5.5', description: 'Big' }];
const out = (o) => console.log(JSON.stringify(o));
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type !== 'user') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request.subtype === 'initialize' ? { models } : {} } });
  out({ type: 'system', subtype: 'init', session_id: 'sess-1', permissionMode: 'default' });
  if (m.message.content === '/context') return out({ type: 'result', is_error: false, result: '**Tokens:** 40k / 400k (10%)' });
  if (m.message.content === 'HANG') return;
  const text = 'echo ' + m.message.content + ' in ' + process.cwd();
  out({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } });
  out({ type: 'result', is_error: false, result: text });
});`, { mode: 0o755 });

  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw); } catch { body = raw; }
    const call = { method: req.method, url: req.url.split('?')[0], raw, body };
    calls.push(call);
    const json = (data, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (call.url.endsWith('/gateway/bot')) {
      return json({ url: `ws://127.0.0.1:${port}`, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } });
    }
    if (call.url === '/files/a%20b.txt') return res.end('file contents');
    if (call.url.endsWith('/commands')) return json(body.map((c) => ({ id: snowflake(), application_id: BOT, version: '1', default_member_permissions: null, ...c })));
    const channel = call.url.match(/\/channels\/(\d+)(\/messages)?$/);
    if (channel?.[2]) return json({ id: snowflake(), channel_id: channel[1], author: user(BOT, { bot: true }), content: '', embeds: [], attachments: [], mentions: [], mention_roles: [], type: 0, timestamp: new Date().toISOString(), components: [], ...body });
    if (channel) return json(threadData(channel[1], OWNER));
    return res.writeHead(204).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    socket = ws;
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    ws.on('message', (data) => {
      const { op } = JSON.parse(data);
      if (op === 1) ws.send(JSON.stringify({ op: 11 }));
      if (op !== 2) return;
      dispatch('READY', { v: 10, user: user(BOT, { bot: true }), guilds: [{ id: GUILD, unavailable: true }], session_id: 's', resume_gateway_url: `ws://127.0.0.1:${port}`, application: { id: BOT, flags: 0 } });
      dispatch('GUILD_CREATE', {
        id: GUILD, name: 'g', owner_id: OWNER, roles: [{ id: GUILD, name: '@everyone', permissions: '0', position: 0, color: 0 }], emojis: [], features: [],
        channels: [{ id: CHANNEL, type: 0, name: 'general', position: 0, permission_overwrites: [] }], threads: [], members: [], presences: [], voice_states: [], stage_instances: [], member_count: 2,
      });
    });
  });

  fs.mkdirSync(path.join(tmp, 'home'));
  fs.writeFileSync(path.join(tmp, 'home/config.json'), JSON.stringify({ token: 'abc.def.ghi', allowedUsers: [OWNER], projectsRoot: root, claudeBin: claude }));
  startBotProcess();
  await until('commands', () => calls.find((c) => c.method === 'PUT' && c.url.endsWith('/commands')));
});

after(() => {
  bot.kill();
  wss.close();
  socket?.terminate();
  server.closeAllConnections();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

let thread;

test('a new thread gets one folder picker, and early messages wait for the choice', async () => {
  thread = createThread(OWNER);
  say(thread, OWNER, 'hello early');
  const [greeting] = await until('greeting', () => sentTo(thread).length && sentTo(thread));
  const [menu] = greeting.components[0].components;
  assert.deepEqual(menu.options.map((o) => o.label).sort(), ['api', 'web']);
  const choice = menu.options.find((o) => o.label === 'web').value;
  pick(thread, 'folder', choice, greeting.components);
  await until('echo', () => sentTo(thread).find((m) => m.content === `echo hello early in ${root}/web`));
  assert.equal(sentTo(thread).filter((m) => m.components?.length).length, 1);
});

test('people not on the list are ignored', async () => {
  const theirs = createThread(STRANGER);
  say(theirs, STRANGER, 'run something');
  say(thread, STRANGER, 'run something');
  command(thread, STRANGER, 'folder', [['path', 'api']]);
  await until('refusal', () => replies().find((r) => r.includes('allowed list')));
  say(thread, OWNER, 'marker');
  await until('echo', () => sentTo(thread).find((m) => m.content?.includes('echo marker')));
  assert.equal(sentTo(theirs).length, 0);
  assert.ok(!sentTo(thread).some((m) => m.content?.includes('run something')));
});

test('/folder switches folders, creates them, and rejects missing ones', async () => {
  command(thread, OWNER, 'folder', [['path', 'nope']]);
  await until('error', () => replies().find((r) => r.includes('is not a folder')));
  command(thread, OWNER, 'folder', [['path', 'fresh'], ['create', true]]);
  await until('confirmation', () => replies().find((r) => r.includes(`${root}/fresh`)));
  say(thread, OWNER, 'moved');
  await until('echo', () => sentTo(thread).find((m) => m.content === `echo moved in ${root}/fresh`));
});

test('folder autocomplete', async () => {
  interact(thread, OWNER, 4, { id: '1', name: 'folder', type: 1, options: [{ name: 'path', type: 3, value: 'ap', focused: true }] });
  await until('suggestions', () => replies().find((r) => r.includes(`"value":"${root}/api"`)));
});

test('attachments are saved on the server and their paths passed on', async () => {
  say(thread, OWNER, 'look', { attachments: [{ id: '9', filename: 'a b.txt', size: 13, url: `http://127.0.0.1:${port}/files/a%20b.txt`, proxy_url: '' }] });
  const { content } = await until('echo', () => sentTo(thread).find((m) => m.content?.includes('echo look')));
  const file = content.match(/Attached file: (\S+)/)[1];
  assert.equal(fs.readFileSync(file, 'utf8'), 'file contents');
});

test('/cli, /mode, /context and /status', async () => {
  command(thread, OWNER, 'context');
  await until('context', () => replies().find((r) => r.includes('40k of 400k')));
  command(thread, OWNER, 'cli', [['command', 'compact']]);
  await until('echo', () => sentTo(thread).find((m) => m.content?.startsWith('echo /compact')));
  command(thread, OWNER, 'mode', [['mode', 'bypassPermissions']]);
  await until('refusal', () => replies().find((r) => r.includes('Bypass mode is turned off')));
  command(thread, OWNER, 'mode', [['mode', 'plan']]);
  await until('mode', () => replies().find((r) => r.includes('Plan only')));
  command(thread, OWNER, 'status');
  await until('status', () => replies().find((r) => r.includes('claude --resume sess-1')));
});

test('/model shows a menu, and choosing from it switches', async () => {
  command(thread, OWNER, 'model');
  const { components } = JSON.parse(await until('menu', () => replies().find((r) => r.includes('"custom_id":"model"'))));
  const [menu] = components[0].components;
  assert.deepEqual(menu.options.map((o) => [o.label, o.default]), [['Default', true], ['Opus 5.5', false]]);
  pick(thread, 'model', 'opus', components);
  await until('confirmation', () => replies().find((r) => r.includes('Model: **Opus 5.5**')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'home/state.json'), 'utf8')).threads[thread].model, 'opus');
});

test('a restart mid-turn is announced, and the thread still works', async () => {
  say(thread, OWNER, 'HANG');
  const stateFile = path.join(tmp, 'home/state.json');
  await until('busy', () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).threads[thread].busy);
  const exited = new Promise((r) => bot.once('exit', r));
  bot.kill('SIGTERM');
  assert.equal(await exited, 0);
  startBotProcess();
  await until('notice', () => sentTo(thread).find((m) => m.content?.includes('restarted')));
  say(thread, OWNER, 'back again');
  await until('echo', () => sentTo(thread).find((m) => m.content?.includes('echo back again')));
});

test('SIGHUP exits with a failure code, so systemd restarts it', async () => {
  const exited = new Promise((r) => bot.once('exit', r));
  bot.kill('SIGHUP');
  assert.equal(await exited, 75);
  output = '';
  startBotProcess();
  await until('connection', () => output.includes('Connected'));
});

test('a second copy refuses to start', async () => {
  const second = spawn(process.execPath, [fileURLToPath(new URL('../bin/persimmon.js', import.meta.url)), 'start'], { env: { ...process.env, PERSIMMON_HOME: path.join(tmp, 'home') } });
  let err = '';
  second.stderr.on('data', (d) => { err += d; });
  assert.equal(await new Promise((r) => second.once('exit', r)), 1);
  assert.match(err, /already running/);
});

test('deleting the thread forgets it', async () => {
  dispatch('THREAD_DELETE', { id: thread, guild_id: GUILD, parent_id: CHANNEL, type: 11 });
  await until('cleanup', () => !JSON.parse(fs.readFileSync(path.join(tmp, 'home/state.json'), 'utf8')).threads[thread]);
  assert.ok(!fs.existsSync(path.join(tmp, 'home/uploads', thread)));
});
