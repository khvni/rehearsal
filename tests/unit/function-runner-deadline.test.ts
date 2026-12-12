import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserbaseFunctionRunner } from "@/lib/browser/function-runner";
import { classifyError } from "@/lib/errors";
import { politeDelay } from "@/lib/fetch/guards";
import { Orchestrator } from "@/lib/orchestrator";
import { FixtureJevClient } from "@/lib/decisions/jev";
import { FixtureLlmClient } from "@/lib/analysis/gemini";
import type { ActivityEvent, BrowserRunner, Experiment, ExperimentStore, PageFetcher } from "@/lib/contracts";

// Control time spent in the politeness gate without real target requests.
vi.mock("@/lib/fetch/guards", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/fetch/guards")>();
  return { ...real, robotsAllows: vi.fn(async () => true), politeDelay: vi.fn(async () => undefined) };
});

const URL = "https://site.test/";
const PAGES: Record<string, string> = {
  [URL]: `<html><head><title>Home</title></head><body><h1>Home</h1><a href="/about">About us</a></body></html>`,
  [`${URL}about`]: `<html><head><title>About</title></head><body><h1>About</h1><p>Who we are</p></body></html>`,
};
const DESKTOP = { name: "desktop" as const, width: 1440, height: 900 };

/** A Function API whose invocations never leave RUNNING; `hang` also stalls every request until it is aborted. */
function stuckBackend(opts: { hang?: boolean } = {}) {
  const calls = { invokes: 0, polls: 0 };
  const fetchImpl = (async (input: RequestInfo | globalThis.URL, init?: RequestInit) => {
    if (String(input).endsWith("/invoke")) calls.invokes += 1;
    else calls.polls += 1;
    if (opts.hang) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }
    return Response.json({ id: "inv_1", status: "RUNNING" });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function fixtureFetcher(): PageFetcher {
  return {
    name: "fixture-fetch",
    async fetchHtml(url) {
      const html = PAGES[url];
      if (html === undefined) throw new Error(`fixture 404: ${url}`);
      return html;
    },
  };
}

function memoryStore(feed: ActivityEvent[] = []): ExperimentStore {
  const all = new Map<string, Experiment>();
  return {
    name: "memory",
    async save(e) {
      all.set(e.id, e);
    },
    async get(id) {
      return all.get(id) ?? null;
    },
    async list() {
      return [...all.values()];
    },
    async appendActivity(_id, event) {
      feed.push(event);
    },
    async activity() {
      return feed;
    },
  };
}

beforeEach(() => {
  process.env.REHEARSAL_ALLOW_PRIVATE = "1"; // fetch is stubbed; skip DNS
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.REHEARSAL_ALLOW_PRIVATE;
  delete process.env.REHEARSAL_BROWSER;
});

describe("simulate with persona journeys", () => {
  async function setup(runner: BrowserRunner, maxAgents?: number) {
    const feed: ActivityEvent[] = [];
    const store = memoryStore(feed);
    const fetcher = fixtureFetcher();
    const orch = new Orchestrator({
      store, fetcher, probeFetcher: fetcher, runner, llm: new FixtureLlmClient(), jev: new FixtureJevClient(),
    });
    const { experiment } = await orch.startExperiment(URL, "Find about us", maxAgents === undefined ? {} : { maxAgents });
    await orch.discover(experiment.id);
    return { orch, store, id: experiment.id, feed };
  }

  it.each([[undefined, 200, 5], [2, 2, 2]])("uses at most five hosted journeys without changing the requested size (%s)", async (requested, configured, expected) => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const { params: { args } } = JSON.parse(String(init?.body));
      return Response.json({
        status: "COMPLETED",
        results: { ok: true, value: { journey: {
          agentId: args.agentId, persona: args.persona, seed: args.seed, steps: [], outcome: "goal-reached", backtracks: 0,
        } } },
      });
    });
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl });
    const { orch, id, feed } = await setup(runner, requested);
    const done = await orch.simulate(id);
    expect(fetchImpl).toHaveBeenCalledTimes(expected);
    expect(done.configuration.maxAgents).toBe(configured);
    expect(done.swarm?.agents).toBe(expected);
    expect(done.swarm?.journeys).toHaveLength(expected);
    expect(done.simulations).toHaveLength(expected);
    expect(feed.some((e) => e.message.includes("Browserbase cap"))).toBe(configured > expected);
  });

  it("does not cap other persona runners", async () => {
    const runner: BrowserRunner = {
      name: "fixture-browser",
      async openPage(url) { return { html: PAGES[url] }; },
      async runTrajectory() { throw new Error("not used"); },
      async runPersonaJourney({ agentId, persona, seed }) {
        return { agentId, persona, seed, steps: [], outcome: "goal-reached", backtracks: 0 };
      },
      async close() {},
    };
    const { orch, id } = await setup(runner, 8);
    expect((await orch.simulate(id)).swarm?.journeys).toHaveLength(8);
  });

  it("defers simulation to a fresh slice if only the save margin remains", async () => {
    const { calls, fetchImpl } = stuckBackend();
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl });
    const { orch, store, id, feed } = await setup(runner);
    const exp = (await store.get(id))!;
    exp.runCheckpoint = { stage: "simulate", attempt: 0, queued: true };
    await store.save(exp);
    const deferred = await orch.runStep(id, { deadlineMs: 1_000, now: () => 0 });
    expect(deferred.runCheckpoint).toMatchObject({ stage: "simulate", queued: true });
    expect(deferred.swarm).toBeUndefined();
    expect(calls.invokes).toBe(0);
    expect(feed.some((e) => e.message.includes("continuing on the next run step"))).toBe(true);
  });

  it("uses graph simulations and defers verification when no hosted journey finishes", async () => {
    const { calls, fetchImpl } = stuckBackend({ hang: true });
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl });
    const replay = vi.spyOn(runner, "runTrajectory");
    const { orch, store, id, feed } = await setup(runner);
    const exp = (await store.get(id))!;
    exp.runCheckpoint = { stage: "simulate", attempt: 0 };
    await store.save(exp);

    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementationOnce((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const pending = orch.runStep(id, { deadlineMs: 3_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const done = await pending;

    expect(calls.invokes).toBeGreaterThan(0);
    expect(done.swarm).toBeUndefined();
    expect(done.simulations).toHaveLength(done.configuration.trajectories);
    expect(feed.some((e) => e.message.includes("using seeded graph simulation"))).toBe(true);
    expect(done.runCheckpoint).toMatchObject({ stage: "verify", attempt: 0 });
    expect(replay).not.toHaveBeenCalled();
  });

  it.each([
    { finished: 0, agent: true },
    { finished: 1, agent: false },
  ])("stops after $finished finished replays without restarting the batch", async ({ finished, agent }) => {
    vi.stubEnv("REHEARSAL_VERIFY_AGENT", agent ? "1" : "0");
    const { calls, fetchImpl } = stuckBackend({ hang: true });
    const operations: string[] = [];
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl: async (input, init) => {
      const { params: { op, args } } = JSON.parse(String(init?.body));
      operations.push(op);
      if (operations.length > finished) return fetchImpl(input, init);
      const { runId, viewport } = args;
      return Response.json({ status: "COMPLETED", results: { ok: true, value: { run: {
        runId, viewport, success: true, steps: [], assertions: [], errors: [], screenshotPaths: [], durationMs: 0,
      } } } });
    } });
    const { orch, store, id } = await setup(runner);
    const exp = (await store.get(id))!;
    exp.simulations = ["a", "b"].map((trajectoryId) => ({
      trajectoryId, steps: [], outcome: "goal-reached", seed: 1, profile: "goal-directed", backtracks: 0,
    }));
    exp.runCheckpoint = { stage: "verify", attempt: 0, queued: true };
    await store.save(exp);

    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementationOnce((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const pending = orch.runStep(id, { deadlineMs: 3_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const done = await pending;

    expect(done.runCheckpoint).toBeUndefined();
    expect(done.browserTests).toHaveLength(finished);
    expect(done.failures).toContainEqual(expect.objectContaining({ stage: "verify", code: "NAV_TIMEOUT" }));
    expect(calls).toEqual({ invokes: 1, polls: 0 });
    vi.useRealTimers();
    await orch.analyze(id);
    expect(operations).toEqual(Array.from({ length: finished + 1 }, () => agent ? "runAgentTask" : "runTrajectory"));
  });

  it("keeps one finished journey when the slice expires and never starts journeys still queued for politeness", async () => {
    const { calls, fetchImpl } = stuckBackend({ hang: true });
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl: async (input, init) => {
      const { params: { args } } = JSON.parse(String(init?.body));
      if (args.agentId !== "agent-0000") return fetchImpl(input, init);
      return Response.json({
        status: "COMPLETED",
        results: { ok: true, value: { journey: {
          agentId: args.agentId, persona: args.persona, seed: args.seed, steps: [], outcome: "goal-reached", backtracks: 0,
        } } },
      });
    } });
    const replay = vi.spyOn(runner, "runTrajectory").mockImplementation(async ({ runId, viewport }) => ({
      runId, viewport, success: true, steps: [], assertions: [], errors: [], consoleErrorCount: 0, screenshotPaths: [], durationMs: 0,
    }));
    const { orch, store, id, feed } = await setup(runner);
    const exp = (await store.get(id))!;
    exp.runCheckpoint = { stage: "simulate", attempt: 0, queued: true };
    await store.save(exp);

    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    timeout.mockImplementationOnce((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    let releaseQueued!: () => void;
    const queued = new Promise<void>((resolve) => { releaseQueued = resolve; });
    vi.mocked(politeDelay).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockImplementation(() => queued);
    try {
      const pending = orch.runStep(id, { deadlineMs: 3_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.invokes).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      const done = await pending;
      expect(timeout).toHaveBeenNthCalledWith(1, 1_000);
      expect(done.runCheckpoint).toBeUndefined();
      expect(done.swarm).toMatchObject({ agents: 1, journeys: [{ agentId: "agent-0000" }], dropOffDistribution: {} });
      expect(done.simulations.map((t) => t.trajectoryId)).toEqual(["agent-0000"]);
      expect(feed.some((e) => e.message.includes("swarm reached the slice deadline"))).toBe(true);
      releaseQueued();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toEqual({ invokes: 1, polls: 0 });
      const verified = await orch.verify(id);
      expect(verified.browserTests.map(({ runId, success }) => [runId, success])).toEqual([
        ["run_agent-0000_desktop", true],
        ["run_agent-0000_mobile", true],
      ]);
      expect(replay.mock.calls.map(([args]) => args.actions)).toEqual([[], []]);
    } finally {
      vi.mocked(politeDelay).mockReset().mockResolvedValue(undefined);
    }
  });

  it.each([["landing", URL, true], ["another page", `${URL}about`, false], ["an unknown page", undefined, false]] as const)(
    "compares an actionless baseline for a finding on %s only when it covers that page",
    async (_page, url, compared) => {
      const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1" });
      const replay = vi.spyOn(runner, "runTrajectory").mockImplementation(async ({ runId, viewport }) => ({
        runId, viewport, success: true, steps: [], assertions: [], errors: [], consoleErrorCount: 0, screenshotPaths: [], durationMs: 0,
      }));
      const { orch, store, id } = await setup(runner);
      const exp = (await store.get(id))!;
      const affectedStates = exp.graph!.states.filter((s) => s.url === url && s.viewport.name === "desktop").map((s) => s.stateId);
      exp.browserTests = [await runner.runTrajectory({ url: URL, runId: "baseline", viewport: DESKTOP, assertions: [], actions: [] })];
      replay.mockClear();
      exp.findings = [{
        findingId: "finding", title: "Unclear heading", severity: "medium", category: "clarity",
        principle: "dont-make-users-think", evidenceType: "reproducible-concern", description: "The heading is unclear",
        affectedStates, affectedActions: [], evidencePaths: [],
        recommendation: "Clarify the heading", verificationStatus: "unverified",
      }];
      await store.save(exp);
      const done = await orch.compare(id);
      expect(replay).toHaveBeenCalledTimes(compared ? 1 : 0);
      expect(done.comparisons).toHaveLength(compared ? 1 : 0);
      expect(done.variants[0]?.status).toBe(compared ? "verified" : "proposed");
    },
  );
});

describe("BrowserbaseFunctionRunner deadline", () => {
  it("aborts a hanging Function API request when the operation budget runs out", async () => {
    const { fetchImpl } = stuckBackend({ hang: true });
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl, timeoutMs: 20, pollMs: 10 });
    const started = Date.now();
    const err = await runner.openPage(URL, DESKTOP).catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    expect(classifyError(err)).toBe("BROWSER_REMOTE_FAILED");
    expect(String(err)).toMatch(/openPage .*20 ms/);
    expect(elapsed).toBeLessThan(1_000);
  }, 10_000);

  it("stops polling an invocation stuck in RUNNING at the deadline", async () => {
    const { calls, fetchImpl } = stuckBackend();
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl, timeoutMs: 30, pollMs: 10 });
    const err = await runner.openPage(URL, DESKTOP).catch((e: unknown) => e);
    expect(String(err)).toMatch(/still RUNNING after 30 ms \(invocation inv_1\)/);
    expect(calls.invokes).toBe(1);
  });
});

describe("discover after a hosted browser timeout", () => {
  it("maps the rest of the crawl with the plain fetcher instead of re-invoking the stuck backend", async () => {
    process.env.REHEARSAL_BROWSER = "browserbase-function";
    const { calls, fetchImpl } = stuckBackend();
    const runner = new BrowserbaseFunctionRunner({ apiKey: "bb", functionId: "fn_1", fetchImpl, timeoutMs: 30, pollMs: 10 });
    const orch = new Orchestrator({ store: memoryStore(), fetcher: fixtureFetcher(), probeFetcher: fixtureFetcher(), runner });
    const exp = await orch.startExperiment(URL, "learn about the team", { viewports: ["desktop", "mobile"] }).then((r) => r.experiment);
    const done = await orch.discover(exp.id);
    expect(calls).toMatchObject({ invokes: 1 });
    expect(done.graph?.states.map((s) => `${s.viewport.name}:${s.url}`).sort()).toEqual([
      `desktop:${URL}`,
      `desktop:${URL}about`,
      `mobile:${URL}`,
      `mobile:${URL}about`,
    ]);
    expect(done.failures.filter((f) => f.stage === "discover")).toEqual([]);
  });
});
