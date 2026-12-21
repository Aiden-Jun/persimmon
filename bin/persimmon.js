#!/usr/bin/env node
import { checkClaude, checkDiscord, loadEnvFile, serviceState } from '../src/checks.js';
import { loadConfig } from '../src/config.js';

const HELP = `Persimmon: Claude Code from Discord threads

  persimmon setup              Connect Discord and Claude Code
  persimmon start              Run in the foreground
  persimmon doctor             Check that everything is in place
  persimmon logs               Follow the service's logs
  persimmon service <action>   install, uninstall, restart or status
`;

function requireConfig() {
  const config = loadConfig();
  if (!config?.token) throw new Error('Not set up yet. Run `persimmon setup`.');
  return config;
}

async function doctor() {
  const config = requireConfig();
  let ok = true;
  const check = async (label, test) => {
    try {
      console.log(`✓ ${label}: ${await test()}`);
    } catch (err) {
      ok = false;
      console.log(`✗ ${label}: ${err.message}`);
    }
  };
  await check('Claude Code', async () => {
    const { version, loggedIn } = await checkClaude(config.claudeBin);
    if (!loggedIn) throw new Error(`${version}, not logged in. Run \`claude auth login\`.`);
    return version;
  });
  await check('Discord', async () => {
    const app = await checkDiscord(config.token);
    if (!app.canReadMessages) throw new Error(`"Message Content Intent" is off for ${app.name}.`);
    return app.name;
  });
  console.log(`  Projects: ${config.projectsRoot}\n  Service: ${serviceState()}`);
  if (!ok) process.exitCode = 1;
}

const [command, action] = process.argv.slice(2);
try {
  loadEnvFile();
  switch (command) {
    case 'setup':
      await (await import('../src/setup.js')).setup();
      break;
    case 'start':
      await (await import('../src/bot.js')).startBot(requireConfig());
      break;
    case 'doctor':
      await doctor();
      break;
    case 'logs':
    case 'service': {
      const service = await import('../src/service.js');
      const actions = {
        install: () => { requireConfig(); service.installService(); },
        uninstall: service.uninstallService,
        restart: service.restartService,
        status: service.serviceStatus,
      };
      if (command === 'logs') service.serviceLogs();
      else if (Object.hasOwn(actions, action ?? '')) actions[action]();
      else throw new Error('Use: persimmon service install | uninstall | restart | status');
      break;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      break;
    default:
      throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
