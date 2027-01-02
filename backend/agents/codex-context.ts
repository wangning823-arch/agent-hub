import { spawn, ChildProcess } from 'child_process';
import { createReadStream } from 'fs';
import { readdir } from 'fs/promises';
import * as path from 'path';
import { createInterface } from 'readline';

interface ContextUsage {
  usedTokens: number;
  totalTokens: number;
  percentage: number;
}

// Rollouts contain per-request usage; cumulative turn usage is not context size.
export async function readCodexContext(home: string, threadId: string): Promise<ContextUsage | null> {
  if (!/^[a-zA-Z0-9-]+$/.test(threadId)) return null;
  async function find(dir: string, depth: number): Promise<string | null> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`)) return file;
      if (entry.isDirectory() && depth > 0) {
        const found = await find(file, depth - 1);
        if (found) return found;
      }
    }
    return null;
  }
  try {
    const file = await find(path.join(home, 'sessions'), 3);
    if (!file) return null;
    let usage = null;
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'event_msg' && event.payload?.type === 'token_count' && event.payload.info) {
          const info = event.payload.info;
          const used = info.last_token_usage?.total_tokens;
          const total = info.model_context_window;
          if (Number.isFinite(used) && total > 0) {
            usage = { usedTokens: used, totalTokens: total, percentage: Math.round(used / total * 100) };
          }
        }
      } catch { /* Ignore partial rollout lines. */ }
    }
    return usage;
  } catch { return null; }
}

// exec treats slash commands as prompts. Use the native app-server RPC instead.
export function compactCodexThread(bin: string, threadId: string, cwd: string,
  env: NodeJS.ProcessEnv, onProcess: (proc: ChildProcess) => void,
  onUsage: (usage: ContextUsage) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    onProcess(proc);
    let settled = false;
    let requested = false;
    let stderr = '';
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      proc.kill();
      error ? reject(error) : resolve();
    };
    const timer = setTimeout(() => finish(new Error('Codex 上下文压缩超时，请重试')), 300000);
    const send = (message: object) => proc.stdin.write(JSON.stringify(message) + '\n');
    const lines = createInterface({ input: proc.stdout });
    proc.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-1000); });
    proc.stdin.on('error', error => finish(error));
    proc.on('error', error => finish(error));
    proc.on('close', () => finish(new Error(`Codex 压缩进程提前退出: ${stderr}`)));
    lines.on('line', line => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.error) return finish(new Error(msg.error.message || 'Codex 压缩失败'));
      if (msg.id === 1) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'thread/resume', params: { threadId, cwd } });
      } else if (msg.id === 2) {
        requested = true;
        send({ id: 3, method: 'thread/compact/start', params: { threadId } });
      } else if (msg.method === 'thread/tokenUsage/updated' && msg.params?.threadId === threadId) {
        const usage = msg.params.tokenUsage;
        if (usage?.modelContextWindow > 0) onUsage({ usedTokens: usage.last.totalTokens,
          totalTokens: usage.modelContextWindow,
          percentage: Math.round(usage.last.totalTokens / usage.modelContextWindow * 100) });
      } else if (requested && msg.params?.threadId === threadId) {
        if (msg.method === 'error') finish(new Error(msg.params.error?.message || 'Codex 压缩失败'));
        if (msg.method === 'thread/compacted') finish();
        if (msg.method === 'turn/completed') {
          const turn = msg.params.turn;
          finish(turn?.status === 'failed' || turn?.status === 'interrupted'
            ? new Error(turn.error?.message || 'Codex 压缩未完成') : undefined);
        }
      }
      // Reject unexpected server requests so the process never waits on an approval UI.
      if (msg.method && msg.id !== undefined) send({ id: msg.id,
        error: { code: -32601, message: 'Unsupported client request during compaction' } });
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-hub', version: '1.0.0' } } });
  });
}
