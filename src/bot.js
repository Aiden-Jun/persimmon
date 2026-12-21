import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  ActionRowBuilder, ActivityType, ApplicationCommandOptionType, Client, Events, GatewayIntentBits,
  InteractionContextType, MessageFlags, StringSelectMenuBuilder,
} from 'discord.js';
import { expandPath, LOCK_FILE, State, suggestFolders, UPLOADS_DIR } from './config.js';
import { summarizeContext, truncate } from './format.js';
import { ThreadSession } from './thread.js';

const MAX_UPLOAD = 25 * 1024 * 1024;

const MODES = [
  { name: 'Ask before acting', value: 'manual' },
  { name: 'Accept edits, ask for the rest', value: 'acceptEdits' },
  { name: 'Plan only', value: 'plan' },
  { name: 'Auto (Claude Code decides what needs asking)', value: 'auto' },
  { name: 'Bypass all permission checks', value: 'bypassPermissions' },
];

const text = (name, description, extra) => ({
  name, description, type: ApplicationCommandOptionType.String, required: true, ...extra,
});
const COMMANDS = [
  {
    name: 'folder',
    description: 'Set the project folder for this thread (starts a new conversation)',
    options: [
      text('path', 'Folder name, or a full path', { autocomplete: true }),
      { name: 'create', description: 'Create it if it does not exist', type: ApplicationCommandOptionType.Boolean },
    ],
  },
  { name: 'stop', description: 'Interrupt Claude' },
  { name: 'new', description: 'Start a new conversation in the same folder' },
  { name: 'mode', description: 'Change the permission mode', options: [text('mode', 'Permission mode', { choices: MODES })] },
  { name: 'model', description: 'Choose the model' },
  { name: 'context', description: 'Show how full the conversation is' },
  { name: 'cli', description: 'Run a Claude Code slash command', options: [text('command', 'For example: /compact')] },
  { name: 'status', description: 'Show the folder, session and settings for this thread' },
].map((command) => ({ ...command, contexts: [InteractionContextType.Guild] }));

export async function startBot(config) {
  await takeLock();
  const state = new State();
  const sessions = new Map();
  const waiting = new Map(); // messages sent before a folder was chosen

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
    presence: { activities: [{ name: 'Create a thread to start', type: ActivityType.Custom }] },
    // The default sweeper forgets archived threads, and messages in a thread
    // that isn't cached are silently dropped.
    sweepers: {},
  });

  const isAllowed = (userId) => config.allowedUsers.includes(userId);
  const inScope = (thread) => !config.channels.length || config.channels.includes(thread.parentId);

  const sessionFor = (channel) => {
    if (!state.get(channel.id)?.cwd) return null;
    if (!sessions.has(channel.id)) sessions.set(channel.id, new ThreadSession({ channel, config, state }));
    return sessions.get(channel.id);
  };

  const forget = (id) => {
    sessions.get(id)?.close();
    sessions.delete(id);
    waiting.delete(id);
    state.delete(id);
    fs.rmSync(path.join(UPLOADS_DIR, id), { recursive: true, force: true });
  };

  // Synchronous up to the first await: the "thread created" and "first message"
  // events can arrive in either order, and only one of them may greet.
  const greet = async (thread) => {
    if (state.get(thread.id)) return;
    state.update(thread.id, {});
    await thread.join().catch(() => {});
    const folders = suggestFolders('', config.projectsRoot).slice(0, 25);
    const components = folders.length
      ? [new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('folder')
            .setPlaceholder('Choose a project folder')
            .addOptions(folders.map((f, i) => ({ label: truncate(path.basename(f), 100), value: `${i}:${path.basename(f).slice(0, 90)}` }))),
        )]
      : [];
    await thread.send({
      content: folders.length
        ? 'Which folder should Claude work in? Choose one, or use `/folder` for any other path.'
        : `There are no folders in \`${config.projectsRoot}\` yet. Use \`/folder\` with \`create\` to make one.`,
      components,
    });
  };

  const setFolder = (channel, cwd) => {
    const existing = sessionFor(channel);
    if (existing) existing.reset(cwd);
    else state.update(channel.id, { cwd });
    const session = sessionFor(channel);
    for (const { prompt, userId } of waiting.get(channel.id) ?? []) session.prompt(prompt, userId);
    waiting.delete(channel.id);
  };

  client.once(Events.ClientReady, async () => {
    console.log(`Connected to Discord as ${client.user.tag}`);
    await client.application.commands.set(COMMANDS);
    // Load known threads into the cache (see `sweepers` above).
    for (const [id, info] of Object.entries(state.threads)) {
      const thread = await client.channels.fetch(id).catch((err) => {
        if (err.code === 10003) forget(id); // deleted while we were away
        return null;
      });
      if (thread && info.busy) {
        state.update(id, { busy: false });
        await thread.send('⚠️ Persimmon restarted while Claude was working. Send a message to continue.').catch(() => {});
      }
    }
  });

  client.on(Events.ThreadCreate, async (thread, isNew) => {
    if (isNew && isAllowed(thread.ownerId) && inScope(thread)) await greet(thread);
  });

  client.on(Events.ThreadDelete, (thread) => {
    if (state.get(thread.id)) forget(thread.id);
  });

  client.on(Events.MessageCreate, async (message) => {
    const { channel, author } = message;
    if (!channel.isThread() || message.system || !isAllowed(author.id)) return;
    if (!state.get(channel.id)) {
      const isNew = Date.now() - channel.createdTimestamp < 60_000;
      if (!isNew || !isAllowed(channel.ownerId) || !inScope(channel)) return;
      greet(channel).catch(logError);
    }
    const prompt = await readMessage(message);
    if (!prompt) return;
    const session = sessionFor(channel);
    if (session) session.prompt(prompt, author.id);
    else waiting.set(channel.id, [...(waiting.get(channel.id) ?? []), { prompt, userId: author.id }]);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete()) {
      const typed = isAllowed(interaction.user.id) ? interaction.options.getFocused() : null;
      const folders = typed === null ? [] : suggestFolders(typed, config.projectsRoot);
      await interaction.respond(folders.filter((f) => f.length <= 100).slice(0, 25).map((f) => ({ name: f, value: f })));
      return;
    }
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!isAllowed(interaction.user.id)) return void (await reply('You are not on this bot\'s allowed list.'));
    if (!interaction.channel?.isThread()) return void (await reply('Use this inside a thread.'));
    try {
      if (interaction.isStringSelectMenu() && interaction.customId === 'folder') await onFolderMenu(interaction);
      else if (interaction.isStringSelectMenu() && interaction.customId === 'model') await onModelMenu(interaction);
      else if (interaction.isMessageComponent()) await onPromptComponent(interaction);
      else if (interaction.isChatInputCommand()) await onCommand(interaction);
    } catch (err) {
      logError(err);
      const content = `⚠️ ${truncate(err.message, 1800)}`;
      if (interaction.replied || interaction.deferred) await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
      else await reply(content);
    }
  });

  async function onFolderMenu(interaction) {
    const name = interaction.component.options.find((o) => o.value === interaction.values[0]).label;
    const cwd = path.join(config.projectsRoot, name);
    if (!isFolder(cwd)) throw new Error(`\`${cwd}\` is not a folder.`);
    await interaction.update({ content: folderSet(cwd), components: [] });
    setFolder(interaction.channel, cwd);
  }

  async function onModelMenu(interaction) {
    const [model] = interaction.values;
    const { label } = interaction.component.options.find((o) => o.value === model);
    await interaction.deferUpdate();
    await sessionFor(interaction.channel).setModel(model);
    await interaction.editReply({ content: `Model: **${label}**`, components: [] });
  }

  async function onPromptComponent(interaction) {
    const [, id, action] = interaction.customId.split(':');
    const session = sessionFor(interaction.channel);
    if (session) await session.onComponent(interaction, id, action);
    else await interaction.update({ components: [] });
  }

  async function onCommand(interaction) {
    const { channel, options, commandName } = interaction;
    if (commandName === 'folder') {
      const cwd = expandPath(options.getString('path'), config.projectsRoot);
      if (options.getBoolean('create')) fs.mkdirSync(cwd, { recursive: true });
      if (!isFolder(cwd)) throw new Error(`\`${cwd}\` is not a folder. Set \`create\` to make it.`);
      await interaction.reply(folderSet(cwd));
      setFolder(channel, cwd);
      return;
    }

    const session = sessionFor(channel);
    if (!session) throw new Error('Set a project folder first with `/folder`.');
    // Mode and model changes wait on Claude Code, which can outlast Discord's 3 seconds.
    await interaction.deferReply();
    switch (commandName) {
      case 'stop':
        await interaction.editReply((await session.interrupt()) ? 'Stopping…' : 'Claude isn\'t working on anything.');
        break;
      case 'new':
        session.reset();
        await interaction.editReply('Started a new conversation.');
        break;
      case 'mode': {
        const mode = options.getString('mode');
        if (mode === 'bypassPermissions' && !config.allowBypass) {
          throw new Error('Bypass mode is turned off. Run `persimmon setup` on the server to turn it on.');
        }
        await session.setMode(mode);
        await interaction.editReply(`Permission mode: **${MODES.find((m) => m.value === mode).name}**`);
        break;
      }
      case 'model': {
        const models = (await session.models()).slice(0, 25);
        if (!models.length) throw new Error('Claude Code didn\'t report any models. Try updating it on the server.');
        const current = session.info.model ?? config.defaultModel ?? 'default';
        const menu = new StringSelectMenuBuilder().setCustomId('model').setPlaceholder('Choose a model').addOptions(
          models.map((m) => ({
            label: truncate(m.displayName, 100),
            value: m.value,
            ...(m.description && { description: truncate(m.description, 100) }),
            default: m.value === current,
          })),
        );
        await interaction.editReply({ content: 'Which model should Claude use?', components: [new ActionRowBuilder().addComponents(menu)] });
        break;
      }
      case 'context':
        await interaction.editReply(summarizeContext(await session.context()));
        break;
      case 'cli': {
        const command = `/${options.getString('command').trim().replace(/^\//, '')}`;
        await interaction.editReply(`\`${truncate(command, 1900)}\``);
        session.prompt(command, interaction.user.id);
        break;
      }
      case 'status': {
        const { cwd, sessionId, mode, model } = session.info;
        await interaction.editReply([
          `**Folder** \`${cwd}\``,
          `**State** ${session.busy ? 'working' : 'idle'}`,
          `**Mode** ${mode ?? config.defaultMode ?? 'Claude Code default'}`,
          `**Model** ${model ?? config.defaultModel ?? 'Claude Code default'}`,
          sessionId ? `**Continue in a terminal** \`cd ${cwd} && claude --resume ${sessionId}\`` : '**Session** not started',
        ].join('\n'));
        break;
      }
    }
  }

  client.on(Events.Error, logError);
  process.on('unhandledRejection', logError);

  const shutdown = (code) => {
    for (const session of sessions.values()) {
      const wasBusy = session.busy;
      session.close();
      // Leave the mark, so the thread hears about it after the restart.
      if (wasBusy) state.update(session.channel.id, { busy: true });
    }
    client.destroy().finally(() => process.exit(code));
  };
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  process.once('SIGHUP', () => shutdown(75)); // a failure code, so systemd starts it again

  try {
    await client.login(config.token);
  } catch (err) {
    if (/disallowed intents/i.test(err.message)) {
      throw new Error('Discord refused the connection: turn on "Message Content Intent" on the Bot page of the Discord developer portal.');
    }
    throw err;
  }
}

const folderSet = (cwd) => `📁 \`${cwd}\`\nSend a message to talk to Claude Code.`;
const isFolder = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
const logError = (err) => console.error(err?.stack ?? err);

/** The message text, plus the server paths of any attached files. */
async function readMessage(message) {
  const parts = message.content ? [message.content] : [];
  const dir = path.join(UPLOADS_DIR, message.channel.id);
  for (const file of message.attachments.values()) {
    try {
      if (file.size > MAX_UPLOAD) throw new Error('it is larger than 25 MB');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, `${file.id}-${path.basename(file.name).replace(/[^\w.-]/g, '_')}`);
      const res = await fetch(file.url);
      if (!res.ok) throw new Error(`Discord returned ${res.status}`);
      fs.writeFileSync(target, Buffer.from(await res.arrayBuffer()));
      parts.push(`Attached file: ${target}`);
    } catch (err) {
      await message.reply(`⚠️ Couldn't download \`${file.name}\`: ${err.message}`).catch(logError);
    }
  }
  return parts.join('\n\n');
}

/** Two bots on one token would answer everything twice, so allow only one. */
async function takeLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true, mode: 0o700 });
  const running = await new Promise((resolve) => {
    const probe = net.connect(LOCK_FILE, () => { probe.destroy(); resolve(true); });
    probe.on('error', () => resolve(false));
  });
  if (running) throw new Error('Persimmon is already running (check `persimmon service status`).');
  fs.rmSync(LOCK_FILE, { force: true });
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => server.once('error', reject).listen(LOCK_FILE, resolve));
  server.unref();
}
