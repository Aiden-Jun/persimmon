import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME } from './config.js';
import { isRoot } from './checks.js';

const UNIT_FILE = '/etc/systemd/system/persimmon.service';
const BIN = fileURLToPath(new URL('../bin/persimmon.js', import.meta.url));

const quote = (s) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;

export function unitFile({ user, home, node, bin, envPath, persimmonHome }) {
  return `[Unit]
Description=Persimmon, Claude Code from Discord
After=network-online.target
Wants=network-online.target

[Service]
User=${user}
WorkingDirectory=${home.replaceAll('%', '%%')}
Environment=${quote(`HOME=${home}`)}
Environment=${quote(`PATH=${envPath}`)}
Environment=${quote(`PERSIMMON_HOME=${persimmonHome}`)}
ExecStart=${quote(node)} ${quote(bin)} start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

function asRoot(command, args, input) {
  const [cmd, ...rest] = isRoot() ? [command, ...args] : ['sudo', command, ...args];
  const stdio = [input === undefined ? 'inherit' : 'pipe', input === undefined ? 'inherit' : 'ignore', 'inherit'];
  const { status, error } = spawnSync(cmd, rest, { input, stdio });
  if (error) throw error;
  if (status !== 0) throw new Error(`\`${[cmd, ...rest].join(' ')}\` failed.`);
}

export function installService() {
  if (!fs.existsSync('/run/systemd/system')) {
    throw new Error('This machine doesn\'t run systemd. Keep `persimmon start` running some other way.');
  }
  const home = os.homedir();
  const unit = unitFile({
    user: os.userInfo().username,
    home,
    node: process.execPath,
    bin: BIN,
    // Claude runs your project's tools, so it needs the PATH you have now.
    envPath: [...new Set([path.join(home, '.local/bin'), ...process.env.PATH.split(':')])].join(':'),
    persimmonHome: HOME,
  });
  asRoot('tee', [UNIT_FILE], unit);
  asRoot('systemctl', ['daemon-reload']);
  asRoot('systemctl', ['enable', 'persimmon']);
  asRoot('systemctl', ['restart', 'persimmon']);
  console.log('Persimmon is running, and will start with the server.\nLogs: persimmon logs');
}

export function uninstallService() {
  asRoot('systemctl', ['disable', '--now', 'persimmon']);
  asRoot('rm', ['-f', UNIT_FILE]);
  asRoot('systemctl', ['daemon-reload']);
  console.log(`Service removed. Settings are still in ${HOME}.`);
}

/**
 * Asks the running bot to exit so systemd starts it again. That needs no root,
 * unlike `systemctl restart`, which is the fallback if there's nothing to ask.
 */
export function restartService() {
  const { stdout } = spawnSync('systemctl', ['show', 'persimmon', '-p', 'MainPID', '--value'], { encoding: 'utf8' });
  const pid = Number(stdout);
  if (!pid) return asRoot('systemctl', ['restart', 'persimmon']);
  process.kill(pid, 'SIGHUP');
  console.log('Restarting. Back in a few seconds.');
}
export const serviceStatus = () => spawnSync('systemctl', ['status', 'persimmon', '--no-pager'], { stdio: 'inherit' });
export const serviceLogs = () => asRoot('journalctl', ['-u', 'persimmon', '-n', '100', '-f']);
