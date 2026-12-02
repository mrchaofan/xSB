/**
 * What the clients' composer (the input box of a conversation) shows of the session: the bound backend's settings and
 * commands, how much context is used, the background work that can be stopped, and the backend's prompt suggestions.
 * Clients that asked for it (`Client.controls`) are sent it whenever it changes (`SessionControls.update`).
 */
import { SessionControls } from "@xsb/protocol";
import type { ContentBlock, PromptSuggestion, SessionUpdate } from "@xsb/protocol";
import { airSuggestions } from "./air-compat.ts";
import type { LiveSession } from "./session.ts";

export class Composer {
  private suggestions: PromptSuggestion[] = [];
  /** Which way the backend gives suggestions: standard ACP, or the legacy `promptSuggestions` metadata. */
  private suggestionFormat?: "standard" | "air";
  private session: LiveSession;

  constructor(session: LiveSession) {
    this.session = session;
  }

  state() {
    const { binding, context, background, rec } = this.session;
    const { backend, setup } = binding;
    return { connected: !!backend, configOptions: backend ? setup.configOptions ?? [] : [],
      selected: rec.selectedConfig ?? {}, used: context.used, size: context.size,
      commands: backend && Array.isArray(setup.availableCommands) ? setup.availableCommands.filter(c => c && typeof c.name === "string" && (c.type === "command" || c.type === "skill" && backend.caps.skill)) : [],
      suggestions: this.suggestions,
      background: background.items(!!backend),
      ...(backend?.caps.skill ? { skill: { inline: !!backend.caps.inlineSkill } } : {}) };
  }

  notify(): void {
    for (const client of this.session.clients) if (client.controls) client.conn.notify(SessionControls.update, {
      agentId: this.session.agentId, controls: this.state(),
    });
  }

  /** The user said something, or a turn starts: the suggestions are gone. `always`: the clients are told even if there were none. */
  clear(always = false): void {
    if (!always && !this.suggestions.length) return;
    this.suggestions = [];
    this.notify();
  }

  /** A new backend binding, or none: its suggestions, and how it gives them, are unknown. */
  reset(): void {
    this.suggestions = [];
    this.suggestionFormat = undefined;
  }

  /** The backend's standard prompt suggestions. */
  suggested(update: SessionUpdate): void {
    this.suggestionFormat = "standard";
    this.suggestions = Array.isArray(update.suggestions) ? update.suggestions.filter((s: any) => Array.isArray(s.prompt) && s.prompt.length && s.prompt.every((b: ContentBlock) => b?.type === "text" || b?.type === "resource_link") && s.prompt.some((b: ContentBlock) => b.type === "resource_link" || b.text?.trim())) : [];
    this.notify();
  }

  /** Legacy suggestions in session information: taken, unless the backend gives standard ones. Returns the update without them. */
  legacy(update: SessionUpdate): SessionUpdate {
    const legacy = airSuggestions(update);
    if (!legacy) return update;
    if (this.suggestionFormat !== "standard") { this.suggestionFormat = "air"; this.suggestions = legacy; this.notify(); }
    // Suggestion metadata is ephemeral; retain unrelated metadata and the title.
    update = { ...update, _meta: { ...update._meta } };
    delete update._meta!.promptSuggestions;
    return update;
  }
}
