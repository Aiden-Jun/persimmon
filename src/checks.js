import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { HOME } from './config.js';

const run = promisify(execFile);
const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19);

export const isRoot = () => process.getuid?.() === 0;

/** Optional ~/.persimmon/env, for things like CLAUDE_CODE_OAUTH_TOKEN. */
export function loadEnvFile() {
  const file = path.join(HOME, 'env');
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export function findClaude() {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.local/bin')];
  return dirs.filter(Boolean).map((d) => path.join(d, 'claude')).find((f) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  });
}

/** {version, loggedIn}, or throws if the CLI can't be run. */
export async function checkClaude(bin) {
  const { stdout: version } = await run(bin, ['--version']);
  // Exits non-zero when logged out, but still prints the JSON.
  const { stdout } = await run(bin, ['auth', 'status']).catch((err) => err);
  let loggedIn = false;
  try {
    loggedIn = JSON.parse(stdout).loggedIn;
  } catch {
    // an older CLI without `auth status`; treat as logged out
  }
  return { version: version.trim(), loggedIn };
}

/** Looks up the bot's application: {id, name, owner, canReadMessages}. */
export async function checkDiscord(token) {
  const res = await fetch('https://discord.com/api/v10/applications/@me', {
    headers: { Authorization: `Bot ${token}` },
  });
  if (res.status === 401) throw new Error('Discord rejected that token.');
  if (!res.ok) throw new Error(`Discord returned ${res.status}.`);
  const app = await res.json();
  return {
    id: app.id,
    name: app.name,
    // An app in a team has a placeholder owner; its real owner is in the team.
    owner: app.team ? app.team.owner_user_id : app.owner?.id,
    canReadMessages: (app.flags & MESSAGE_CONTENT_FLAGS) !== 0,
  };
}

export const serviceState = () =>
  spawnSync('systemctl', ['is-active', 'persimmon'], { encoding: 'utf8' }).stdout?.trim() || 'not available';
