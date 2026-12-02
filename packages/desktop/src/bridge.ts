import type { ComposerState, ConversationEntry, FileChange } from "@xsb/protocol";
/**
 * What crosses between main and the renderer: the shapes `window.xsb` returns
 * and the events it delivers. The renderer is plain JavaScript, so this file
 * is the one written definition of that contract; ../renderer/mock.js is a
 * second implementation of it, with sample data.
 *
 * They are the hub's shapes (@xsb/protocol) where those fit a screen, and a
 * view of them where they do not: a transcript is a list of entries.
 *
 * Words are the renderer's: it reads `window.xsb.language` and has a table
 * for each (../renderer/text.js). Main hands it facts, and errors already
 * worded in that language, since only main can tell what an error is about.
 */
import type { AgentInfo, BackendRun, Boundary, DeliveredAs, DiscardReason, OriginMeta, Plan, QuestionAnswer, QuestionItem, QuestionState, Task } from "@xsb/protocol";
import type { Content } from "./content.ts";
import type { WebAnnotation } from "./page-annotations.ts";

/**
 * One line of an agent's transcript. `id` is its identity: the same id again replaces it.
 * What was said, by the user, a peer or the agent, is content (content.ts).
 */
export type Entry = { id: string } & (
  /** `discarded`: this delivery ended without confirmation. `pending`: waiting for insertion evidence. */
  | { kind: "input"; origin: OriginMeta; content: Content; discarded?: boolean; pending?: boolean;
      delivery?: "waiting" | "sending"; canCancel?: boolean;
      /** Why delivery ended; `detail` is the error. `unsent`: xsb never had it (sent again under its id). */
      reason?: DiscardReason; detail?: string; unsent?: boolean;
      /** How the model was given it, where that differs (images it cannot see, text saved to a file, a note in front). */
      deliveredAs?: DeliveredAs;
      /** It answers or skips a question: the question's card shows it. */
      reply?: boolean }
  | { kind: "output"; content: Content; streaming?: boolean; run?: BackendRun; stopReason?: string; runOrigin?: unknown }
  /** A source published this readable entry directly to the conversation. */
  | { kind: "publication"; source: ConversationEntry["source"]; markdown: string; withdrawn?: true }
  /** A Markdown plan the agent showed (`plan_update`: Claude's approved plan, a Codex proposal), in its last revision. */
  | { kind: "plan"; turnId?: string | null; markdown: string }
  | { kind: "tool"; turnId?: string | null; title: string; status: "pending" | "running" | "paused" | "unknown" | "done" | "failed";
      /** Its work goes on in the background (ACP `background`); `backgroundEnded`: it left that list with no final status. */
      background?: boolean; backgroundEnded?: boolean; toolKind?: string; changes?: (FileChange & { uri: string })[]; imagePath?: string; savedFile?: { path: string; uri: string }; name?: string; input?: unknown; output?: unknown; terminalOutput?: string }
  | { kind: "permission"; turnId?: string | null; background?: boolean; detail: string; outcome?: "allowed" | "rejected" | "cancelled" }
  /** Historical questions can be read. Only the client holding a live ACP request can submit an answer. */
  | { kind: "question"; turnId?: string; background?: boolean; questionId: string; questions: QuestionItem[]; state: QuestionState; answers?: QuestionAnswer[]; source?: "acp"; delivery?: "async"; answerable?: boolean }
  | { kind: "error"; turnId?: string | null; text: string }
  /** Where what the model sees starts anew: before it, the model sees nothing (`cleared`) or only a handoff. */
  | { kind: "boundary"; boundary: Boundary }
);

export type TranscriptPage = { entries: Entry[]; cursor: number | null; partialTurnIds: string[]; deferred?: true };

/**
 * The latest foreground activity observed during the turn. A tool's `detail` names the call and
 * `since` is when its current phase was observed, including when another parallel call finishes first.
 * An agent with no turn running has none; one that waits for the user's approval says so in its state.
 */
export type Activity = { kind: "waiting" | "thinking" | "writing" | "preparing" | "tool" | "toolPaused" | "toolUnknown"; detail?: string; since: string };

/** Metadata used to preview a file that exists on disk. */
export type Artifact = { missing?: boolean; sessionIds?: string[]; fileUri?: string; id: string; name: string; kind: "markdown" | "html" | "image" | "video" | "text" | "unsupported"; agentId: string; path: string; url: string; updatedAt: string };

/**
 * A web page of the side panel (pages.ts), shown where the window's document lays out a place for it (renderer/page-slot.js).
 * `window`: it is shown in a window of its own, `pinned` on top of the others. `agent`: an agent opened it and drives it.
 * `favicon`: the site's icon (http(s) or data: image), once the page named one.
 * `annotating`: the user is annotating it; `annotations`: the notes embedded in its current document.
 */
export type PageView = { sessionId?: string; id: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; window: boolean; pinned: boolean; agent: boolean; background?: boolean; controlling?: boolean; annotating?: boolean; annotations?: number; tone?: "claude" | "default"; error?: string; favicon?: string };

/**
 * `missing` is set when the backend is one of the known agents and its
 * program cannot be found: the program's name, for the user to say where it is (`locateProgram`, clis.ts).
 */
/** How far something done to several agents got: their ids, and why it stopped if it did. */
export type Progress = { done: string[]; failed?: string; error?: string };

export type BackendView = { name: string; command: string; installed: boolean; missing?: string; cli?: "codex" | "claude"; configPath?: string;
  /** What the user runs in a terminal to sign the agent's program in: by its path when the terminal would not find it. */
  /** The Volcengine Ark plan xSB's agent uses instead of its own configuration (ark.ts). */
  ark?: { profile: string; model: string } };

export type { CliCheck, CliConfig } from "./agent-cli.ts";
export type { ArkModel, ArkPlan, ArkStatus } from "./ark.ts";

/** Everything a window shows at first. A window without a workspace gets `{ workspace: null, recent }` instead. */
export type Snapshot = {
  workspace: { name: string; path: string; id?: string; previousPaths?: string[] };
  autoArchive: boolean;
  backends: BackendView[];
  agents: AgentInfo[];
  tasks: Task[];
  artifacts: Artifact[];
  transcripts: Record<string, Entry[]>;
  history: Record<string, number | null>;
  /** Subscribed conversations whose saved first page is read when opened. */
  deferredHistory: Record<string, true>;
  /** Turns with only late records on the loaded pages. */
  partialTurnIds: Record<string, string[]>;
  /** Agent id -> what it is doing, for those with a turn running. */
  activities: Record<string, Activity>;
  /** Agent id -> the plans its backend shows now (ACP v2 `plan_update`), for those that show any. */
  plans: Record<string, Plan[]>;
  /** The page tabs. */
  pages: PageView[];
};

/** `focus`: the user did it, and the page takes the keyboard. `fromPage`: the keyboard is in the web page shown now, which is about to go. */
export type TabActivation = { focus: boolean; fromPage: boolean };

/** What changed since. Things are replaced by key: an agent, task, artifact and entry by `id`, a role by `name`. */
export type Event =
  | { agentId: string; controls: ComposerState }
  | { agent: AgentInfo }
  | { autoArchive: boolean }
  | { removedAgent: string }
  | { artifact: Artifact }
  | { filesChanged: string }
  /** `activate`: the page's tab becomes the active one of its conversation. */
  | { page: PageView; activate?: TabActivation }
  | { removedPage: string }
  /** The connection to the workspace's hub is gone. Opening the workspace again makes a new one. */
  | { hub: "down" }
  /** To the editor of a note (renderer/annotation.js, page-host.ts): the element the user selected. A new `seq` is a new selection. */
  | { annotationEditor: { pageId: string; seq: number; label: string; tone: "claude" | "default" } }
  /** To a window's overlay (renderer/overlay.js, overlay.ts): what to show; its answer goes back with `seq`. */
  | { overlay: { kind: string; seq: number; [key: string]: unknown } }
  /** A confirmed note on a page of `sessionId`, for that conversation's composer (page-annotations.ts `WebAnnotation`). */
  | { webAnnotation: { pageId: string; sessionId?: string; annotation: WebAnnotation } }
  /** The user cleared these notes on the page: the composer drops them too. */
  | { webAnnotationsRemoved: { pageId: string; sessionId?: string; ids: string[] } }
  /** Show this agent's conversation: the user clicked a notification of it. */
  | { showAgent: string; entryId?: string }
  /** The application menu asked for the settings. */
  | { openSettings: true }
  /** Close the focused tab, or its window. Native page views report their own focus separately from DOM focus. */
  | { closeTabOrWindow: true; pageId?: string }
  /** Where arkcli asks the user to sign in, for when it opened no browser (ark.ts `login`). */
  | { arkLoginUrl: string }
  /** The window opened or reconnected its workspace from the application menu. */
  | { workspaceChanged: true }
  /** What the agent is doing now; `null` when its turn is over. */
  | { agentId: string; activity: Activity | null }
  /** The plans the agent's backend shows now: all of them, empty when it shows none. */
  | { agentId: string; plans: Plan[] }
  | { agentId: string; entry: Entry }
  | { agentId: string; transcript: TranscriptPage }
  | { agentId: string; partialTurnIds: string[] }
  | { agentId: string; removedEntry: string };
