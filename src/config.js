import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = process.env.PERSIMMON_HOME || path.join(os.homedir(), '.persimmon');
export const CONFIG_FILE = path.join(HOME, 'config.json');
export const STATE_FILE = path.join(HOME, 'state.json');
export const UPLOADS_DIR = path.join(HOME, 'uploads');
export const LOCK_FILE = path.join(HOME, 'lock.sock');

const DEFAULTS = {
  token: '',
  allowedUsers: [],
  channels: [], // empty: any channel the bot can see
  projectsRoot: os.homedir(),
  claudeBin: 'claude',
  defaultMode: null, // null: whatever your Claude Code settings say
  defaultModel: null,
  allowBypass: false,
  idleMinutes: 30,
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${file}: ${err.message}`);
  }
}

// Write-then-rename, so a crash can't leave a half-written file. Owner-only:
// the config holds the bot token.
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadConfig() {
  const saved = readJson(CONFIG_FILE);
  return saved && { ...DEFAULTS, ...saved };
}

export const saveConfig = (config) => writeJson(CONFIG_FILE, config);

/** Which folder and Claude session each Discord thread belongs to. */
export class State {
  constructor(file = STATE_FILE) {
    this.file = file;
    this.threads = readJson(file)?.threads ?? {};
  }

  get(id) {
    return this.threads[id];
  }

  update(id, patch) {
    this.threads[id] = { ...this.threads[id], ...patch };
    this.save();
    return this.threads[id];
  }

  delete(id) {
    delete this.threads[id];
    this.save();
  }

  save() {
    writeJson(this.file, { threads: this.threads });
  }
}

export function expandPath(input, root) {
  const trimmed = input.trim();
  const expanded = trimmed.replace(/^~(?=$|\/)/, os.homedir());
  return path.resolve(root, expanded);
}

function subfolders(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => path.join(dir, e.name))
      .map((full) => ({ full, stat: fs.statSync(full, { throwIfNoEntry: false }) }))
      .filter((e) => e.stat?.isDirectory())
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
      .map((e) => e.full);
  } catch {
    return [];
  }
}

/** Folders matching what's typed so far, most recently changed first. */
export function suggestFolders(typed, root) {
  const text = typed.trim();
  const full = expandPath(text || '.', root);
  const browsing = !text || text.endsWith('/') || text === '~';
  const dir = browsing ? full : path.dirname(full);
  const needle = browsing ? '' : path.basename(full).toLowerCase();
  return subfolders(dir).filter((f) => path.basename(f).toLowerCase().includes(needle));
}
