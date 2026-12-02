import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeHandoff } from '@xsb/protocol';

export async function codexSupportsContext() {
  let directory;
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xsb-codex-schema-'));
    await promisify(execFile)(process.env.CODEX_PATH || 'codex', ['app-server', 'generate-ts', '--experimental', '--out', directory], { timeout: 3000 });
    const [start, steer, kind] = await Promise.all(['TurnStartParams', 'TurnSteerParams', 'AdditionalContextKind'].map(type => fs.readFile(path.join(directory, 'v2', `${type}.ts`), 'utf8')));
    return [start, steer].every(type => /\badditionalContext\?:/.test(type)) && kind.includes('"untrusted"');
  } catch { return false; }
  finally { if (directory) await fs.rm(directory, { recursive: true, force: true }); }
}

export function codexHandoff(request) {
  const value = request._meta?.[NativeHandoff];
  if (!value) return {};
  if (request.prompt.some(block => block.type === 'text' && /^\s*\//.test(block.text))) throw new Error('请用普通提问开始迁移后的会话，而不是斜杠命令。');
  return { additionalContext: { xsb_handoff: { kind: 'untrusted', name: 'xsb_handoff', value } } };
}
