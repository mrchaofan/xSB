import { fileURLToPath } from 'node:url';

export function handoffAdapter(name) {
  const claude = name === 'claude-agent-acp';
  const helper = JSON.stringify(fileURLToPath(new URL(`../src/${claude ? 'claude' : 'codex'}-handoff.mjs`, import.meta.url)));
  const files = claude ? {
    'v2/agent.js': [
      ['const routing = this.auth.routing();', 'const routing = { ...this.auth.routing(), ...xsbClaudeByok?.route };'],
      ['await applyProviderRoute(q, routing.settings);', 'if (xsbClaudeByok) await xsbClaudeByok.apply(q); else await applyProviderRoute(q, routing.settings);'],
      ['                auth,\n                _meta,', '                auth,\n                _meta: { ..._meta, [NativeHandoff]: 1 },'],
      ['hooks: withClientHooks(client?.hooks, {', 'hooks: withClientHooks(client?.hooks, { UserPromptSubmit: [{ hooks: [session.xsbHandoff.hook] }],'],
    ],
    'v2/session.js': [
      ['export class V2Session {', 'export class V2Session {\n    xsbHandoff = new ClaudeHandoff();'],
      ['        const remoteControl = this.remoteControl.mayRun(request.prompt);', '        try { this.xsbHandoff.validate(params); } catch (error) { throw RequestError.invalidParams({}, error.message); }\n        const remoteControl = this.remoteControl.mayRun(request.prompt);'],
      ['                pending.pushed = true;', `                try { this.xsbHandoff.arm(params, uuid, pending, this.foreground || [...this.pending.values()].some(p => p.pushed)); }
                catch (error) { return this.failPrompt(uuid, RequestError.invalidParams({}, error.message)); }
                pending.pushed = true;`],
      ['    failPrompt(uuid, error) {', '    failPrompt(uuid, error) {\n        this.xsbHandoff.clear(uuid, error);'],
      ['    failPending(error) {', '    failPending(error) {\n        this.xsbHandoff.clear(undefined, error);'],
      ['        for (const uuid of served)\n            this.steeredPrompts.delete(uuid);', '        for (const uuid of served.length ? served : [this.cycleCommand]) if (uuid) this.xsbHandoff.clear(uuid);\n        for (const uuid of served)\n            this.steeredPrompts.delete(uuid);'],
      ['    stopForeground() {', '    stopForeground() {\n        this.xsbHandoff.clear(undefined, RequestError.requestCancelled());'],
    ],
  } : {
    'index.js': [
      ['        providers: {},\n        session: {\n          prompt: {\n            embeddedContext: {},', '        _meta: await codexSupportsContext() ? { [NativeHandoff]: 1 } : {},\n        providers: {},\n        session: {\n          prompt: {\n            embeddedContext: {},'],
      ['      const request = toV1PromptRequest(params);', '      const request = toV1PromptRequest(params);\n      try { codexHandoff(request); } catch (error) { throw RequestError.invalidParams({}, error.message); }'],
      ['      input: input2,\n      approvalPolicy: agentMode.approvalPolicy,', '      input: input2,\n      ...codexHandoff(request),\n      approvalPolicy: agentMode.approvalPolicy,'],
      ['        prompt: params.prompt,\n        clientUserMessageId', '        prompt: params.prompt,\n        _meta: params._meta,\n        clientUserMessageId'],
      ['      input: buildPromptItems(params.prompt),', '      input: buildPromptItems(params.prompt),\n      ...codexHandoff(params),'],
    ],
  };
  const seen = new Set();
  return { name: `xsb-handoff-${name}`, transform(code, id) {
    const modulePath = id.replaceAll('\\', '/');
    const file = Object.keys(files).find(file => modulePath.endsWith(`/@agentclientprotocol/${name}/dist/${file}`));
    if (!file) return;
    for (const [before, after] of files[file]) {
      if (code.split(before).length !== 2) throw Error(`Review ${name}/${file}: upstream handoff integration point changed (${before.trim()})`);
      code = code.replace(before, () => after);
    }
    seen.add(file);
    let imports = `import { NativeHandoff } from '@xsb/protocol';\nimport { ${claude ? 'ClaudeHandoff' : 'codexHandoff, codexSupportsContext'} } from ${helper};\n`;
    if (file === 'v2/agent.js') {
      const byok = JSON.stringify(fileURLToPath(new URL('../src/claude-byok.ts', import.meta.url)));
      imports += `import { takeClaudeByok } from ${byok};\nconst xsbClaudeByok = takeClaudeByok(process.env);\n`;
    }
    return code.replace(/^(#![^\n]*\n)?/, prefix => prefix + imports);
  }, buildEnd(error) {
    if (!error && seen.size !== Object.keys(files).length) throw Error(`Missing native handoff integration in ${name}`);
  } };
}
