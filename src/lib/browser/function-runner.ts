import {
  AgentJourney,
  type AgentRunArgs,
  type BrowserFunctionParams,
  type BrowserRun,
  type BrowserRunner,
  type BrowserbaseFunctionRunnerOptions,
  type DomPatch,
  type OpenPageResult,
  type PersonaJourneyArgs,
  type TrajectoryArgs,
  type Viewport,
} from "../contracts";
import { RehearsalError, RemoteTimeoutError } from "../errors";
import { omit } from "../omit";
import { assertPublicUrl, politeDelay, robotsAllows } from "../fetch/guards";
import { isQuotaStatus, reportProviderQuota } from "../telemetry";
import { errorText } from "./types";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API_BASE = "https://api.browserbase.com";
const TERMINAL = new Set(["COMPLETED", "FAILED"]);

interface Invocation {
  id: string;
  status: string;
  results?: unknown;
  error?: unknown;
}

/**
 * Runs each browser operation inside the published Browserbase Function
 * (functions/rehearsal-browser), so Stagehand executes next to its browser session.
 * Used on workerd, where Stagehand itself cannot run.
 */
export class BrowserbaseFunctionRunner implements BrowserRunner {
  readonly name = "browserbase-function";
  readonly supportsAgent = true;
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;

  constructor(private opts: BrowserbaseFunctionRunnerOptions) {
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async openPage(url: string, viewport: Viewport, opts?: { patches?: DomPatch[]; shotName?: string }): Promise<OpenPageResult> {
    await assertPublicUrl(url);
    const out = (await this.call({ op: "openPage", args: { url, viewport, ...(opts?.patches ? { patches: opts.patches } : {}) } })) as OpenPageResult & { shots?: { name: string; png: string }[] };
    const shots = out.shots ?? [];
    // Keep the same contract as local runners: screenshotPath points into the evidence dir.
    if (shots.length > 0) out.screenshotPath = this.saveShot(shots[shots.length - 1].name, shots[shots.length - 1].png);
    delete out.shots;
    return out;
  }

  async runTrajectory(args: TrajectoryArgs): Promise<BrowserRun> {
    await assertPublicUrl(args.url);
    const out = (await this.call({ op: "runTrajectory", args: { ...args } })) as { run: BrowserRun; shots?: { name: string; png: string }[] };
    out.run.screenshotPaths = (out.shots ?? []).flatMap((s) => [this.saveShot(s.name, s.png)]);
    return out.run;
  }

  async runAgentTask(args: AgentRunArgs): Promise<BrowserRun> {
    await assertPublicUrl(args.url);
    const out = (await this.call({ op: "runAgentTask", args: { ...args } })) as { run: BrowserRun; shots?: { name: string; png: string }[] };
    out.run.screenshotPaths = (out.shots ?? []).flatMap((s) => [this.saveShot(s.name, s.png)]);
    return out.run;
  }

  async runPersonaJourney(args: PersonaJourneyArgs, signal?: AbortSignal): Promise<AgentJourney> {
    signal?.throwIfAborted();
    // The Jev client cannot cross the wire (JSON drops its methods); the Function selects its own from its secrets.
    const params: BrowserFunctionParams = { op: "runPersonaJourney", args: omit(args, ["jev"]) };
    const out = (await this.callPersonaJourney(params, signal)) as {
      journey: AgentJourney;
      shots?: { name: string; png: string }[];
    };
    const journey = AgentJourney.parse(out.journey);
    const shots = out.shots ?? [];
    if (journey.dropOff && shots.length > 0) {
      journey.dropOff.screenshotPath = this.saveShot(shots[shots.length - 1].name, shots[shots.length - 1].png);
    }
    return journey;
  }

  private async callPersonaJourney(params: BrowserFunctionParams, signal?: AbortSignal): Promise<unknown> {
    if (!signal) return this.call(params);
    // DNS and the shared robots cache cannot be cancelled per journey.
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([this.call(params, signal), cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Best-effort evidence write — read-only runtimes degrade to keeping the (remote) path name. */
  private saveShot(name: string, pngB64: string): string {
    const dir = this.opts.evidenceDir ?? join(process.cwd(), "data", "evidence");
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${name}.png`);
      writeFileSync(file, Buffer.from(pngB64, "base64"));
      return file;
    } catch {
      return `${dir}/${name}.png`;
    }
  }

  async close(): Promise<void> {}

  private async api(path: string, init?: RequestInit): Promise<Invocation> {
    const base = this.opts.apiBase ?? API_BASE;
    let res: Response;
    try {
      res = await this.fetchImpl(`${base}${path}`, {
        ...init,
        headers: { "content-type": "application/json", "x-bb-api-key": this.opts.apiKey },
      });
    } catch (e) {
      throw new RehearsalError("BROWSER_REMOTE_FAILED", `Browserbase Function API unreachable: ${errorText(e, 160)}`);
    }
    if (!res.ok) {
      const body = errorText(await res.text().catch(() => ""), 200);
      if (isQuotaStatus(res.status)) {
        await reportProviderQuota("browserbase", res.status, `Function API ${path.split("/").slice(0, 4).join("/")}`);
        throw new RehearsalError(
          "PROVIDER_QUOTA",
          `Browserbase Function API ${res.status === 402 ? "402 Payment Required" : "429 Too Many Requests"} on ${path.split("/").slice(0, 4).join("/")}: provider quota exhausted — ${body}`,
        );
      }
      throw new RehearsalError("BROWSER_REMOTE_FAILED", `Browserbase Function API ${res.status} on ${path.split("/").slice(0, 4).join("/")}: ${body}`);
    }
    return (await res.json()) as Invocation;
  }

  private async call(params: BrowserFunctionParams, budget?: AbortSignal): Promise<unknown> {
    // Hosted ops keep the politeness contract caller-side: each Function
    // invocation is its own process, so only this gate can space invocations
    // on one host apart — robots.txt first, then the per-host slot.
    const target = await assertPublicUrl(String(params.args.url));
    budget?.throwIfAborted();
    if (!(await robotsAllows(target))) throw new Error(`robots.txt disallows ${target.pathname}`);
    budget?.throwIfAborted();
    await politeDelay(target);
    const timeoutMs = this.opts.timeoutMs ?? 180_000;
    const pollMs = this.opts.pollMs ?? 2_000;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const timedOut = (inv?: Invocation) =>
      new RemoteTimeoutError(
        inv
          ? `Browserbase Function ${params.op} still ${inv.status} after ${timeoutMs} ms (invocation ${inv.id})`
          : `Browserbase Function ${params.op} invoke got no response within ${timeoutMs} ms`,
      );
    // Every API call is cut off at the operation deadline, so slow responses cannot overrun the budget.
    const request = async (path: string, inv?: Invocation, init?: RequestInit) => {
      budget?.throwIfAborted();
      const ms = remaining();
      if (ms <= 0) throw timedOut(inv);
      const timeout = AbortSignal.timeout(ms);
      const signal = budget ? AbortSignal.any([budget, timeout]) : timeout;
      try {
        return await this.api(path, { ...init, signal });
      } catch (e) {
        budget?.throwIfAborted();
        if (timeout.aborted) throw timedOut(inv);
        throw e;
      }
    };
    let inv = await request(`/v1/functions/${this.opts.functionId}/invoke`, undefined, {
      method: "POST",
      body: JSON.stringify({ params }),
    });
    while (!TERMINAL.has(inv.status)) {
      const ms = Math.min(pollMs, remaining());
      if (ms <= 0) throw timedOut(inv);
      budget?.throwIfAborted();
      await this.sleep(ms);
      inv = await request(`/v1/functions/invocations/${inv.id}`, inv);
    }
    if (inv.status === "FAILED") {
      throw new RehearsalError("BROWSER_REMOTE_FAILED", `Browserbase Function ${params.op} failed (invocation ${inv.id}): ${errorText(JSON.stringify(inv.error ?? inv.results ?? "no details"), 240)}`);
    }
    const out = inv.results as { ok?: boolean; value?: unknown; error?: string } | undefined;
    if (!out || out.ok !== true) {
      // The Function reports its own errors as { ok: false, error } so the original message (and its code) survives.
      throw new Error(out?.error ?? `Browserbase Function ${params.op} returned no result (invocation ${inv.id})`);
    }
    return out.value;
  }
}

/** Stand-in on runtimes that cannot start a browser; every call fails with BROWSER_UNAVAILABLE. */
export class UnavailableRunner implements BrowserRunner {
  readonly name = "no-browser";
  constructor(private reason: string) {}
  private fail(): never {
    throw new RehearsalError("BROWSER_UNAVAILABLE", this.reason);
  }
  async openPage(): Promise<OpenPageResult> {
    this.fail();
  }
  async runTrajectory(): Promise<BrowserRun> {
    this.fail();
  }
  async close(): Promise<void> {}
}
