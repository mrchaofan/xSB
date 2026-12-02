import { NativeHandoff, RpcError } from '@xsb/protocol';

export class ClaudeHandoff {
  pending;

  validate(params) {
    if (this.pending) throw new Error('前一条 Claude 交接尚未确认，不能将它交给另一条输入。');
    if (!params._meta?.[NativeHandoff]) return;
    const blocks = params.prompt;
    if (blocks.length !== 1 || blocks[0].type !== 'text' || /^\s*\//.test(blocks[0].text))
      throw new Error('Claude 交接需要空闲会话中的一条普通文本提问；不支持时不会把交接拼入用户消息。');
  }

  arm(params, uuid, prompt, busy) {
    this.validate(params);
    const context = params._meta?.[NativeHandoff];
    if (!context) return;
    if (busy) throw new Error('Claude 交接要求目标会话空闲。');
    const record = { uuid, context, session: params.sessionId, text: params.prompt[0].text, reject: prompt.reject };
    const resolve = prompt.resolve;
    prompt.resolve = receipt => {
      if (this.pending !== record) return resolve(receipt);
      record.inserted = () => resolve(receipt);
    };
    this.pending = record;
  }

  hook = async input => {
    const record = this.pending;
    if (!record || input.agent_id || (input.source != null && input.source !== 'sdk') || input.session_id !== record.session || input.prompt !== record.text) return {};
    this.pending = undefined;
    record.inserted?.();
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: record.context } };
  };

  clear(uuid, error) {
    const record = this.pending;
    if (record && (uuid === undefined || record.uuid === uuid)) {
      this.pending = undefined;
      if (record.inserted && error?.code === RpcError.CANCELLED) record.inserted();
      else record.reject(error ?? new Error('Claude 未确认接收交接上下文；请检查 UserPromptSubmit 钩子及客户端版本。'));
    }
  }
}
