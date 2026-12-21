import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

// Set by Claude Code for its own children. If persimmon was itself started from
// inside a Claude Code session they must not leak into the ones it launches.
const PARENT_SESSION_VARS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
];

function cleanEnv(env) {
  const clean = { ...env };
  for (const name of PARENT_SESSION_VARS) delete clean[name];
  return clean;
}

const SERVER = 'persimmon';

/** What Claude Code calls a tool passed to ClaudeProcess. */
export const toolName = (name) => `mcp__${SERVER}__${name}`;

/**
 * One running `claude` process: the stock CLI in its streaming mode, one JSON
 * object per line each way.
 *
 * Events: init(message), mode(name), text(string), tool({name, input}),
 * permission({id, tool, input, suggestions}), cancel(id), result(message),
 * exit({code, stderr, expected}).
 *
 * `tools` are extra tools for Claude: {name, description, inputSchema, run}.
 * `run(input)` returns the text Claude sees, or throws to report a failure.
 * `scratch` works on an unsaved copy of the conversation.
 */
export class ClaudeProcess extends EventEmitter {
  #child;
  #calls = new Map();
  #stderr = '';
  #stopping = false;
  #ready;
  #tools;

  constructor({ bin, cwd, sessionId, model, mode, allowBypass, addDir, tools = [], scratch = false, env = process.env }) {
    super();
    this.#tools = tools;
    const args = [
      '-p', '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--permission-prompt-tool', 'stdio',
    ];
    if (sessionId) args.push('--resume', sessionId);
    if (scratch) args.push('--no-session-persistence', ...(sessionId ? ['--fork-session'] : []));
    if (model) args.push('--model', model);
    if (mode) args.push('--permission-mode', mode);
    if (allowBypass) args.push('--allow-dangerously-skip-permissions');
    if (addDir) args.push('--add-dir', addDir);

    // Served over this same connection, so there is nothing else to run.
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [SERVER]: { type: 'sdk', name: SERVER } } }));

    this.#child = spawn(bin, args, { cwd, env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child.stdin.on('error', () => {}); // a dead process is reported by 'close'
    this.#child.stderr.on('data', (d) => {
      this.#stderr = (this.#stderr + d).slice(-4000);
    });
    readline.createInterface({ input: this.#child.stdout }).on('line', (line) => this.#onLine(line));

    let spawnError;
    this.#child.on('error', (err) => { spawnError = err; });
    this.#child.on('close', (code) => {
      for (const call of this.#calls.values()) call.reject(new Error('Claude Code exited'));
      this.#calls.clear();
      this.emit('exit', {
        code,
        stderr: spawnError ? `Could not start ${bin}: ${spawnError.message}` : this.#stderr.trim(),
        expected: this.#stopping,
      });
    });

    this.#ready = this.#call({ subtype: 'initialize', sdkMcpServers: [SERVER] });
    this.#ready.catch(() => {}); // 'exit' reports a process that died starting up
  }

  /** The models this account can use: [{value, displayName, description}]. */
  async models() {
    return (await this.#ready).models ?? [];
  }

  send(text) {
    this.#write({ type: 'user', message: { role: 'user', content: text } });
  }

  interrupt() {
    return this.#call({ subtype: 'interrupt' });
  }

  setMode(mode) {
    return this.#call({ subtype: 'set_permission_mode', mode });
  }

  setModel(model) {
    return this.#call({ subtype: 'set_model', model });
  }

  /** `decision` is {behavior:'allow', updatedInput, …} or {behavior:'deny', message}. */
  answerPermission(id, decision) {
    this.#write({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response: decision },
    });
  }

  stop() {
    this.#stopping = true;
    this.#child.kill('SIGTERM');
    setTimeout(() => this.#child.kill('SIGKILL'), 5000).unref();
  }

  #write(message) {
    if (this.#child.stdin.writable) this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #call(request) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.#calls.set(id, { resolve, reject });
      this.#write({ type: 'control_request', request_id: id, request });
    });
  }

  #onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // stray non-protocol output
    }
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') this.emit('init', msg);
        if (msg.permissionMode) this.emit('mode', msg.permissionMode);
        break;
      case 'assistant':
        if (msg.parent_tool_use_id) break; // subagent chatter
        for (const block of msg.message.content) {
          if (block.type === 'text' && block.text.trim()) this.emit('text', block.text);
          if (block.type === 'tool_use') this.emit('tool', block);
        }
        break;
      case 'result':
        this.emit('result', msg);
        break;
      case 'control_request':
        this.#onControlRequest(msg);
        break;
      case 'control_cancel_request':
        this.emit('cancel', msg.request_id);
        break;
      case 'control_response': {
        const { request_id: id, subtype, response, error } = msg.response;
        const call = this.#calls.get(id);
        this.#calls.delete(id);
        if (subtype === 'error') call?.reject(new Error(error));
        else call?.resolve(response);
        break;
      }
    }
  }

  async #onControlRequest({ request_id: id, request }) {
    if (request.subtype === 'can_use_tool') {
      this.emit('permission', {
        id,
        tool: request.tool_name,
        input: request.input,
        suggestions: request.permission_suggestions ?? [],
      });
      return;
    }
    if (request.subtype === 'mcp_message') {
      const reply = await this.#onMcpMessage(request.message);
      this.#write({
        type: 'control_response',
        response: { subtype: 'success', request_id: id, response: { mcp_response: { jsonrpc: '2.0', id: request.message.id ?? 0, ...reply } } },
      });
      return;
    }
    // Never leave the CLI waiting on something persimmon doesn't implement.
    this.#write({
      type: 'control_response',
      response: { subtype: 'error', request_id: id, error: `Unsupported request: ${request.subtype}` },
    });
  }

  async #onMcpMessage({ method, params }) {
    switch (method) {
      case 'initialize':
        return {
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER, version: '1' },
          },
        };
      case 'tools/list':
        return {
          result: {
            tools: this.#tools.map(({ name, description, inputSchema }) => ({
              name, description, inputSchema, _meta: { 'anthropic/alwaysLoad': true },
            })),
          },
        };
      case 'tools/call': {
        const tool = this.#tools.find((t) => t.name === params.name);
        if (!tool) return { error: { code: -32602, message: `Unknown tool: ${params.name}` } };
        try {
          return { result: { content: [{ type: 'text', text: await tool.run(params.arguments ?? {}) }] } };
        } catch (err) {
          return { result: { isError: true, content: [{ type: 'text', text: err.message }] } };
        }
      }
      case 'ping':
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return { result: {} };
      default:
        return { error: { code: -32601, message: `Unsupported method: ${method}` } };
    }
  }
}

/**
 * What Claude Code's own /context prints. It runs on a copy of the conversation,
 * because the output would otherwise join the context it measures. (The one-shot
 * `claude -p /context` is no good here: it can answer before the CLI has loaded
 * its settings, and then reports the wrong window size.)
 */
export async function contextReport(options) {
  const claude = new ClaudeProcess({ ...options, scratch: true });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Claude Code took too long to answer.')), 60_000);
      claude.on('result', (msg) => {
        if (msg.is_error) reject(new Error(msg.result || msg.errors?.join('\n') || 'Claude Code reported an error.'));
        else resolve(msg.result);
      });
      claude.on('exit', ({ stderr }) => reject(new Error(stderr || 'Claude Code exited.')));
      claude.models().then(() => claude.send('/context'), () => {}); // once it has started up
    });
  } finally {
    clearTimeout(timer);
    claude.stop();
  }
}
