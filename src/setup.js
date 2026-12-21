import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { checkClaude, checkDiscord, findClaude, isRoot } from './checks.js';
import { CONFIG_FILE, expandPath, loadConfig, saveConfig } from './config.js';
import { installService } from './service.js';

const PERMISSIONS = PermissionsBitField.resolve([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
]);

async function withPrompt(output, use) {
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  rl.on('SIGINT', () => process.exit(130));
  try {
    return (await use(rl)).trim();
  } finally {
    rl.close();
  }
}

const ask = async (question, fallback = '') =>
  (await withPrompt(process.stdout, (rl) => rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `))) || fallback;

async function askSecret(question) {
  process.stdout.write(`${question}: `);
  const silent = new Writable({ write: (chunk, enc, done) => done() });
  const answer = await withPrompt(silent, (rl) => rl.question(''));
  process.stdout.write('\n');
  return answer;
}

const confirm = async (question, fallback) =>
  /^y/i.test((await ask(`${question} (${fallback ? 'Y/n' : 'y/N'})`)) || (fallback ? 'y' : 'n'));

const idList = (input) => input.split(/[\s,]+/).filter((id) => /^\d{17,20}$/.test(id));

export async function setup() {
  if (!process.stdin.isTTY) throw new Error('Setup asks questions, so run it in a terminal.');
  const config = loadConfig() ?? {};

  console.log('\n1. Claude Code');
  const claudeBin = findClaude();
  if (!claudeBin) {
    throw new Error('Claude Code isn\'t installed. Run `curl -fsSL https://claude.ai/install.sh | bash`, then set up again.');
  }
  config.claudeBin = claudeBin;
  let claude = await checkClaude(claudeBin);
  console.log(`   Found ${claude.version}`);
  if (!claude.loggedIn && (await confirm('   It isn\'t logged in. Log in now?', true))) {
    spawnSync(claudeBin, ['auth', 'login'], { stdio: 'inherit' });
    claude = await checkClaude(claudeBin);
  }
  console.log(claude.loggedIn ? '   Logged in' : '   Not logged in. Run `claude auth login` before using the bot.');

  console.log('\n2. Discord bot');
  console.log('   Create an application at https://discord.com/developers/applications');
  console.log('   On its Bot page, turn on "Message Content Intent" and copy the token.');
  let app;
  while (!app) {
    const token = (await askSecret(`   Bot token, hidden as you paste${config.token ? ' (Enter keeps the current one)' : ''}`)) || config.token;
    if (!token) continue;
    try {
      app = await checkDiscord(token);
      config.token = token;
    } catch (err) {
      console.log(`   ${err.message}`);
    }
  }
  console.log(`   Connected to ${app.name}`);
  while (!app.canReadMessages) {
    await ask(`   "Message Content Intent" is off. Turn it on at\n   https://discord.com/developers/applications/${app.id}/bot\n   then press Enter`);
    app = await checkDiscord(config.token);
  }

  console.log('\n3. Who can use it');
  console.log('   Anyone listed here can run commands on this server through Claude.');
  do {
    config.allowedUsers = idList(await ask('   Discord user IDs', (config.allowedUsers?.length ? config.allowedUsers : [app.owner]).join(', ')));
  } while (!config.allowedUsers.length);
  config.channels = idList(await ask('   Only in these channel IDs (Enter for all, "all" to clear)', config.channels?.join(', ')));

  console.log('\n4. Projects');
  const root = expandPath(await ask('   Folder that holds your projects', config.projectsRoot ?? path.join(os.homedir(), 'projects')), os.homedir());
  fs.mkdirSync(root, { recursive: true });
  config.projectsRoot = root;

  console.log('\n5. Permissions');
  if (isRoot()) {
    config.allowBypass = false;
    console.log('   Bypass mode is unavailable: Claude Code doesn\'t allow it as root.');
  } else {
    console.log('   Claude asks in the thread before running commands or editing files.');
    config.allowBypass = await confirm('   Make a "bypass all checks" mode available with /mode?', config.allowBypass ?? false);
  }

  saveConfig(config);
  console.log(`\nSaved to ${CONFIG_FILE}`);
  console.log('\nInvite the bot to your Discord server:');
  console.log(`https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=${PERMISSIONS}\n`);

  if (fs.existsSync('/run/systemd/system') && (await confirm('Run it as a service that starts with this machine?', true))) installService();
  else console.log('Start it with: persimmon start');
}
