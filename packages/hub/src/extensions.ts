/**
 * What an extension of the hub may do with the streams (docs/STORAGE.md 5): record its own facts, keep its own views
 * of any events, observe, and keep large contents. Deciding is `Hub.hooks`.
 *
 * An extension is named as a plugin is, and owns what bears its name: the event types `ext.<name>.*`, the projectors
 * named `ext.<name>.*`, and the stream `ext/<name>`. It writes only its own types, to its own stream or to a
 * conversation of the project's. The hub's events stay the hub's: what they mean is not an extension's to say.
 */
import type { Event, Projector } from "@xsb/store";
import type { Hub } from "./hub.ts";
import { pluginNamed } from "./plugins.ts";
import type { Mark, Observer } from "./state.ts";
import { sessionOf } from "./state.ts";

/**
 * Given to the hub as it is made. `setup` registers the extension's projectors and observers, before any stream is
 * read, so that its views fold every event there is; it appends nothing yet.
 */
export type ExtensionSetup = { name: string; setup(ext: Extension): void };

export class Extension {
  readonly name: string;
  /** Its own stream: facts of no one conversation. */
  readonly stream: string;
  readonly projectors: { register<S>(projector: Projector<S>): void };
  readonly blobs: { put(bytes: Uint8Array | string): string; get(ref: string): Buffer | undefined };
  private hub: Hub;
  private types: string;

  constructor(hub: Hub, name: string) {
    if (!pluginNamed(name)) throw new Error(`Invalid extension name: ${name}`);
    this.hub = hub;
    this.name = name;
    this.stream = `ext/${name}`;
    this.types = `ext.${name}.`;
    this.projectors = {
      register: projector => {
        if (!projector.name.startsWith(this.types)) throw new Error(`Extension ${name} names its projectors ${this.types}…, not ${projector.name}`);
        hub.state.register(projector);
      },
    };
    this.blobs = hub.state.blobs;
  }

  /** Record its facts: `ext.<name>.*` events, in its own stream or a conversation's. */
  append(stream: string, events: Event[]): Mark[] {
    const foreign = events.find(event => typeof event?.type !== "string" || !event.type.startsWith(this.types) || event.type === this.types);
    if (foreign) throw new Error(`Extension ${this.name} appends only ${this.types}* events, not ${foreign?.type}`);
    if (stream !== this.stream && !this.reaches(stream)) throw new Error(`Extension ${this.name} may not append to ${stream}`);
    return this.hub.state.commit(stream, events);
  }

  view<S>(stream: string, projector: Projector<S>): S {
    return this.hub.state.view(stream, projector);
  }

  on(prefix: string, observer: Observer): () => void {
    return this.hub.on(prefix, observer);
  }

  /** A conversation the project lists and the user has not deleted. */
  private reaches(stream: string): boolean {
    const id = sessionOf(stream);
    const rec = id === undefined ? undefined : this.hub.state.session(id);
    return !!rec && !this.hub.state.agent(rec.agentId)?.deleted;
  }
}
