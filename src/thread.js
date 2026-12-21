import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } from 'discord.js';
import { ClaudeProcess, contextReport, toolName } from './claude.js';
import { UPLOADS_DIR } from './config.js';
import { codeBlock, describeTool, permissionBody, rememberOption, toMessages, truncate } from './format.js';

const COLOR = 0xec5800;
const PREVIEW_LIMIT = 3500;
const ACTIVITY_LIMIT = 1800;
const ACTIVITY_DELAY = 1200; // batch tool lines instead of editing on every call
const PING_AFTER = 60_000; // mention the user when a turn took longer than this

const MAX_SEND = 100 * 1024 * 1024; // no Discord server accepts more from a bot
const SEND_FILE = toolName('send_file');

/** One Discord thread, connected to one Claude Code session. */
export class ThreadSession {
  #claude = null;
  #busy = false;
  #user = null; // who to mention
  #turnStart = 0;
  #saidSomething = false;
  #stopRequested = false;
  #prompts = new Map(); // permission requests and questions awaiting the user
  #outbox = Promise.resolve(); // keeps messages in order
  #activity = { lines: [], message: null, timer: null };
  #typing = null;
  #idle = null;

  constructor({ channel, config, state }) {
    this.channel = channel;
    this.config = config;
    this.state = state;
  }

  get info() {
    return this.state.get(this.channel.id);
  }

  get busy() {
    return this.#busy;
  }

  // ---- what the user can do ----

  prompt(text, userId) {
    this.#user = userId;
    const question = [...this.#prompts.values()].find((p) => p.questions);
    if (question) {
      this.#answerQuestion(question, text);
      return;
    }
    this.#claude ??= this.#launch();
    if (!this.#busy) this.#setBusy(true);
    this.#claude.send(text);
  }

  async interrupt() {
    if (!this.#busy || !this.#claude) return false;
    this.#stopRequested = true;
    await this.#claude.interrupt();
    return true;
  }

  async setMode(mode) {
    await this.#claude?.setMode(mode);
    this.state.update(this.channel.id, { mode });
  }

  async setModel(model) {
    await this.#claude?.setModel(model);
    this.state.update(this.channel.id, { model });
  }

  context() {
    const { cwd, sessionId, model } = this.info;
    return contextReport({ bin: this.config.claudeBin, cwd, sessionId, model: model ?? this.config.defaultModel });
  }

  async models() {
    if (!this.#claude) {
      this.#claude = this.#launch();
      this.#setBusy(false); // starts the idle timer
    }
    return this.#claude.models();
  }

  /** Start a fresh conversation, optionally in another folder. */
  reset(cwd = this.info.cwd) {
    this.close();
    this.state.update(this.channel.id, { cwd, sessionId: null, busy: false });
  }

  /** Stop the process. The conversation resumes on the next message. */
  close() {
    const claude = this.#claude;
    this.#claude = null;
    claude?.removeAllListeners();
    claude?.on('exit', () => {});
    claude?.stop();
    this.#expirePrompts('Session closed');
    this.#setBusy(false);
    clearTimeout(this.#idle);
  }

  /** Handle a button or menu on one of this thread's prompts. */
  async onComponent(interaction, id, action) {
    const prompt = this.#prompts.get(id);
    if (!prompt) {
      await interaction.update({ components: [] });
      await interaction.followUp({ content: 'That request is no longer active.', flags: 64 });
      return;
    }
    await interaction.deferUpdate();
    this.#user = interaction.user.id;
    if (prompt.questions) {
      if (action !== String(prompt.index)) return; // a second click on an answered question
      this.#answerQuestion(prompt, interaction.values.map((i) => prompt.questions[prompt.index].options[i].label).join(', '));
      return;
    }
    if (action === 'deny') {
      this.#settle(prompt, { behavior: 'deny', message: 'The user denied this request.' }, '❌ Denied');
      return;
    }
    const decision = { behavior: 'allow', updatedInput: prompt.input };
    if (action === 'always' && prompt.remember) decision.updatedPermissions = prompt.remember.updates;
    this.#settle(prompt, decision, action === 'always' ? `✅ ${prompt.remember.label}` : '✅ Allowed');
  }

  // ---- the Claude process ----

  #launch() {
    const { cwd, sessionId, model, mode } = this.info;
    const uploads = `${UPLOADS_DIR}/${this.channel.id}`;
    fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
    const claude = new ClaudeProcess({
      bin: this.config.claudeBin,
      cwd,
      sessionId,
      model: model ?? this.config.defaultModel,
      mode: mode ?? this.config.defaultMode,
      allowBypass: this.config.allowBypass,
      addDir: uploads,
      tools: [{
        name: 'send_file',
        description:
          'Send a file from this machine to the user, who is reading along in a Discord thread and cannot open local paths. ' +
          'PNG, JPEG, GIF and WebP images are shown inline; anything else is a download. ' +
          'Use it when the user asks for a file, or when an image you made is the answer.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Absolute path of the file' } },
          required: ['path'],
        },
        run: (input) => this.#sendFile(path.resolve(cwd, input.path)),
      }],
    });
    claude.on('init', (msg) => {
      if (this.info.sessionId !== msg.session_id) this.state.update(this.channel.id, { sessionId: msg.session_id });
      // A message sent mid-turn starts its own turn once the first one ends.
      if (!this.#busy) this.#setBusy(true);
    });
    claude.on('mode', (reported) => {
      const current = reported === 'default' ? 'manual' : reported; // two names for one mode
      // Approving a plan, for example, changes the mode from inside Claude Code.
      const known = this.info.mode ?? this.config.defaultMode;
      if (known && known !== current) this.state.update(this.channel.id, { mode: current });
    });
    claude.on('text', (text) => {
      this.#saidSomething = true;
      this.#say(text);
    });
    claude.on('tool', (block) => {
      if (!['AskUserQuestion', 'ExitPlanMode', SEND_FILE].includes(block.name)) this.#addActivity(describeTool(block, cwd));
    });
    claude.on('permission', (request) => {
      if (request.tool !== SEND_FILE) {
        this.#ask(request);
      } else if (this.#isShareable(path.resolve(cwd, request.input.path))) {
        claude.answerPermission(request.id, { behavior: 'allow', updatedInput: request.input });
      } else {
        // "Always allow" would cover every file on the machine, so don't offer it.
        this.#ask({ ...request, suggestions: [] });
      }
    });
    claude.on('cancel', (id) => {
      const prompt = this.#prompts.get(id);
      if (prompt) this.#retire(prompt, 'No longer needed');
    });
    claude.on('result', (msg) => this.#onResult(msg));
    claude.on('exit', (exit) => this.#onExit(exit));
    return claude;
  }

  /** Files Claude may send unasked: the project's, the user's own uploads, and temporary ones. */
  #isShareable(file) {
    const real = (p) => fs.realpathSync(p);
    try {
      const target = real(file); // follows links, so one can't point out of the project
      return [this.info.cwd, `${UPLOADS_DIR}/${this.channel.id}`, os.tmpdir()].some((dir) => target.startsWith(real(dir) + path.sep));
    } catch {
      return !fs.existsSync(file); // sending it will explain that it's missing
    }
  }

  async #sendFile(file) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`There is no file at ${file}`);
    if (stat.size > MAX_SEND) throw new Error('The file is too large for Discord.');
    this.#flushActivity();
    this.#activity = { lines: [], message: null, timer: null };
    let failure;
    await this.#post(async () => {
      try {
        await this.channel.send({ files: [{ attachment: file, name: path.basename(file) }] });
      } catch (err) {
        failure = err;
      }
    });
    if (failure?.code === 40005) throw new Error('The file is larger than this Discord server allows.');
    if (failure) throw new Error(`Discord refused the file: ${failure.message}`);
    this.#saidSomething = true;
    return 'Sent.';
  }

  #onResult(msg) {
    if (msg.errors?.some((e) => /No conversation found/i.test(e))) {
      this.#say('⚠️ This conversation no longer exists on the server. Use `/new` to start over.');
      this.close();
      return;
    }
    const stopped = this.#stopRequested;
    if (stopped) {
      this.#say('⏹️ Stopped.');
    } else if (!this.#saidSomething) {
      // Errors, and commands like /cost, produce a result but no reply.
      const text = msg.result || msg.errors?.join('\n');
      if (text) this.#say(msg.is_error ? `⚠️ ${text}` : text);
    }
    const took = Date.now() - this.#turnStart;
    this.#setBusy(false);
    if (!stopped && took > PING_AFTER) {
      const minutes = Math.floor(took / 60_000);
      const seconds = Math.round((took % 60_000) / 1000);
      this.#say(`-# ✓ ${minutes}m ${seconds}s ${this.#mention()}`);
    }
  }

  #onExit({ code, stderr }) {
    const wasBusy = this.#busy;
    this.#claude = null;
    this.#expirePrompts('Claude Code exited');
    this.#setBusy(false);
    clearTimeout(this.#idle);
    if (!wasBusy && !code) return;
    const detail = stderr ? `\n${codeBlock(truncate(stderr, 1500))}` : '';
    this.#say(`⚠️ Claude Code exited${code === null ? '' : ` (code ${code})`}.${detail}\nYour next message picks the conversation back up.`);
  }

  #setBusy(busy) {
    this.#busy = busy;
    if (this.info && Boolean(this.info.busy) !== busy) this.state.update(this.channel.id, { busy });
    clearInterval(this.#typing);
    clearTimeout(this.#idle);
    this.#stopRequested = false;
    if (busy) {
      this.#turnStart = Date.now();
      this.#saidSomething = false;
      const type = () => {
        if (!this.#prompts.size) this.channel.sendTyping().catch(() => {});
      };
      type();
      this.#typing = setInterval(type, 8000);
    } else if (this.#claude) {
      this.#idle = setTimeout(() => this.close(), this.config.idleMinutes * 60_000);
    }
  }

  // ---- permission requests and questions ----

  #ask(request) {
    const questions = request.tool === 'AskUserQuestion' ? request.input.questions : null;
    const prompt = { ...request, questions, index: 0, answers: {}, message: null };
    prompt.remember = rememberOption(request.suggestions);
    this.#prompts.set(prompt.id, prompt);
    this.#post(async () => {
      if (!this.#prompts.has(prompt.id)) return; // cancelled before it was shown
      prompt.message = await this.channel.send(questions ? this.#questionMessage(prompt) : this.#permissionMessage(prompt));
    });
  }

  #permissionMessage(prompt) {
    const { id, tool, input, remember } = prompt;
    const isPlan = tool === 'ExitPlanMode';
    const { text, lang } = tool === SEND_FILE ? { text: input.path, lang: '' } : permissionBody(tool, input, this.info.cwd);
    const tooLong = text.length > PREVIEW_LIMIT;
    const shown = truncate(text, PREVIEW_LIMIT);
    let description = lang !== null ? codeBlock(shown, lang) : shown;
    if (tooLong) description += '\n⚠️ Shortened. The attached file has all of it.';
    if (remember?.detail) description += `\n-# ${truncate(remember.detail, 400)}`;

    const button = (action, label, style) =>
      new ButtonBuilder().setCustomId(`ask:${id}:${action}`).setLabel(label).setStyle(style);
    const buttons = [button('allow', isPlan ? 'Approve plan' : 'Allow', ButtonStyle.Success)];
    if (remember) buttons.push(button('always', remember.label, ButtonStyle.Secondary));
    buttons.push(button('deny', isPlan ? 'Keep planning' : 'Deny', ButtonStyle.Danger));

    return {
      ...this.#ping(),
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR)
          .setTitle(isPlan ? 'Claude has a plan' : tool === SEND_FILE ? 'Send this file here?' : truncate(`Allow ${tool}?`, 200))
          .setDescription(description),
      ],
      files: tooLong ? [{ attachment: Buffer.from(text), name: 'request.txt' }] : [],
      components: [new ActionRowBuilder().addComponents(buttons)],
    };
  }

  #questionMessage(prompt) {
    const { id, index, questions } = prompt;
    const { question, options, multiSelect } = questions[index];
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`ask:${id}:${index}`)
      .setPlaceholder(multiSelect ? 'Choose one or more' : 'Choose one')
      .setMaxValues(multiSelect ? options.length : 1)
      .addOptions(options.map((o, i) => ({ label: truncate(o.label, 100), value: String(i) })));
    const list = options.map((o) => `**${o.label}**${o.description ? `: ${o.description}` : ''}`).join('\n');
    return {
      ...this.#ping(),
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR)
          .setTitle(truncate(question, 256))
          .setDescription(truncate(`${list}\n\n-# Choose below, or type your own answer.`, 4000)),
      ],
      components: [new ActionRowBuilder().addComponents(menu)],
    };
  }

  #answerQuestion(prompt, answer) {
    const { question } = prompt.questions[prompt.index];
    prompt.answers[question] = answer;
    prompt.index += 1;
    if (prompt.index === prompt.questions.length) {
      const updatedInput = { ...prompt.input, answers: prompt.answers };
      this.#settle(prompt, { behavior: 'allow', updatedInput }, `✅ ${answer}`);
      return;
    }
    this.#post(async () => {
      await this.#closeMessage(prompt.message, `✅ ${answer}`);
      if (this.#prompts.has(prompt.id)) prompt.message = await this.channel.send(this.#questionMessage(prompt));
    });
  }

  #settle(prompt, decision, note) {
    this.#claude?.answerPermission(prompt.id, decision);
    this.#retire(prompt, note);
  }

  #retire(prompt, note) {
    this.#prompts.delete(prompt.id);
    this.#post(() => this.#closeMessage(prompt.message, note));
  }

  #expirePrompts(note) {
    for (const prompt of this.#prompts.values()) this.#retire(prompt, note);
  }

  async #closeMessage(message, note) {
    if (!message) return;
    const embed = EmbedBuilder.from(message.embeds[0]).setFooter({ text: truncate(note, 500) });
    await message.edit({ embeds: [embed], components: [] });
  }

  // ---- talking to Discord ----

  #mention() {
    return this.#user ? `<@${this.#user}>` : '';
  }

  #ping() {
    return this.#user ? { content: this.#mention(), allowedMentions: { users: [this.#user] } } : {};
  }

  #post(task) {
    this.#outbox = this.#outbox.then(task).catch((err) => {
      console.error(`[${this.channel.id}] Discord: ${err.message}`);
    });
    return this.#outbox;
  }

  #say(text) {
    this.#flushActivity();
    this.#activity = { lines: [], message: null, timer: null };
    for (const content of toMessages(text)) {
      this.#post(() => this.channel.send({ content, allowedMentions: { users: this.#user ? [this.#user] : [] } }));
    }
  }

  // Consecutive tool calls share one message that is edited as they come in.
  #addActivity(line) {
    let activity = this.#activity;
    const length = activity.lines.reduce((n, l) => n + l.length + 4, line.length);
    if (length > ACTIVITY_LIMIT) {
      this.#flushActivity();
      activity = this.#activity = { lines: [], message: null, timer: null };
    }
    activity.lines.push(line);
    activity.timer ??= setTimeout(() => this.#flushActivity(), ACTIVITY_DELAY);
  }

  #flushActivity() {
    const activity = this.#activity;
    if (!activity.timer) return; // nothing new
    clearTimeout(activity.timer);
    activity.timer = null;
    const content = activity.lines.map((l) => `-# ${l}`).join('\n');
    this.#post(async () => {
      if (activity.message) await activity.message.edit(content);
      else activity.message = await this.channel.send(content);
    });
  }

  /** Resolves once everything queued so far has been sent. */
  settled() {
    return this.#outbox;
  }
}
