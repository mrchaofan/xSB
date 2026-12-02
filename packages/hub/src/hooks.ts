/**
 * The decision points: where an extension may veto or rewrite a change before it is appended. Every point exists
 * whether or not anything is registered on it. Observing is not here: observers subscribe to the streams (`Hub.on`).
 *
 * Handlers of a point run in registration order, each given what the one before returned. A veto, or a throw
 * (fail-closed), stops the chain and is reported (`vetoed`). A handler must decide synchronously: a Promise would be
 * taken for a decision before it settled, so one is a veto.
 */
export type Veto = { veto: string };
export const isVeto = (x: unknown): x is Veto => typeof x === "object" && x !== null && "veto" in x;

type Points = Record<string, unknown>;

export type HookReports = { vetoed(point: string, payload: unknown, veto: Veto): void };

export class Hooks<Decide extends Points> {
  private deciders = new Map<PropertyKey, ((payload: any) => any)[]>();
  private reports: HookReports;

  constructor(reports: HookReports) {
    this.reports = reports;
  }

  decider<K extends keyof Decide>(point: K, handler: (payload: Decide[K]) => Decide[K] | Veto): void {
    this.deciders.set(point, [...(this.deciders.get(point) ?? []), handler]);
  }

  decide<K extends keyof Decide>(point: K, payload: Decide[K]): Decide[K] | Veto {
    let current = payload;
    for (const handler of this.deciders.get(point) ?? []) {
      let next: Decide[K] | Veto;
      try {
        next = handler(current);
        if (next && typeof (next as any).then === "function") {
          void Promise.resolve(next).catch(() => {});
          next = { veto: `${String(point)}: decision hooks must be synchronous` };
        }
      } catch (e) {
        next = { veto: `${String(point)}: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (isVeto(next)) {
        this.reports.vetoed(String(point), current, next);
        return next;
      }
      current = next;
    }
    return current;
  }
}
