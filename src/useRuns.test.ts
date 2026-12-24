import { type IntenticApi, resetSandboxScope } from "@intentic/extension-api";
import { fakeSessionApi } from "@intentic/extension-api/session-testing";
import { AgentsListSchema } from "@intentic/sandbox-contract/schemas/agents-list";
import { WorkspaceChildrenSchema } from "@intentic/sandbox-contract/schemas/workspace/workspace-tree";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, effectScope, nextTick } from "vue";
import { bindHost } from "./host";
import { hostQuery } from "./hostQuery.testing";
import { parseManifest, runManifestPath } from "./runs";
import type { Story } from "./stories";
import { RUN, STORY, useRuns } from "./useRuns";

const story = (slug: string): Story => ({
    repo: `app`,
    path: `app/docs/user-stories/${slug}.md`,
    slug,
    title: slug,
    group: ``,
});

interface Turn {
    readonly conversationId: string;
    readonly prompt: string;
    readonly sendAfter?: string;
    readonly sendAfterEnd?: true;
}

interface Harness {
    api: IntenticApi;
    readonly files: Map<string, string>;
    readonly turns: Turn[];
    // Every stop and every take-back, by the session it names, in order.
    readonly stops: string[];
    // The sessions open now: what each works on, or the one it waits for.
    readonly roster: Map<string, { readonly status: string; readonly after?: string | undefined }>;
    fail: string | undefined;
    // Every POST /agent waits on this while it is set, to look at a run halfway through its start.
    hold: Promise<void> | undefined;
}

const quiet = { plan: false, question: false, permission: false, capability: false, credential: false, conflict: false };

const harness = (stories: Readonly<Record<string, string>>): Harness => {
    const files = new Map(Object.entries(stories));
    const state: Harness = {
        files,
        turns: [],
        stops: [],
        roster: new Map(),
        fail: undefined,
        hold: undefined,
        api: undefined as unknown as IntenticApi,
    };
    const summary = (id: string, status: string, after: string | undefined) => ({
        id,
        status,
        provider: `claude`,
        harness: `native`,
        updatedAt: 1,
        attention: quiet,
        ...(after === undefined
            ? {}
            : {
                  next: { kind: `land`, after, count: 1 },
                  queue: { items: [{ id: `booked`, text: `the brief`, voice: `person`, queuedAt: 1, revision: 3, after }], revision: 3, paused: `scheduled`, after },
              }),
    });
    state.api = {
        ...fakeSessionApi().api,
        sandbox: {
            key: (...parts: readonly string[]) => [`sandbox`, ...parts],
            reachable: () => true,
            query: hostQuery,
            rpc: {
                workspace: {
                    children: async () => {
                        const entries = [...files.keys()]
                            .filter((file) => file.endsWith(`/run.json`))
                            .map((file) => {
                                const dir = file.slice(0, -`/run.json`.length);
                                return { name: dir.split(`/`).at(-1) ?? dir, path: dir, type: `dir` as const };
                            });
                        return WorkspaceChildrenSchema.parse({ entries, hidden: 0 });
                    },
                },
                agents: {
                    list: async () =>
                        AgentsListSchema.parse({ rev: 1, agents: [...state.roster].map(([id, { status, after }]) => summary(id, status, after)) }),
                },
            },
            json: async (path: string, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? `{}`)) as Turn;
                if (path === `/agent`) {
                    state.turns.push(body);
                    await state.hold;
                    if (state.fail !== undefined && body.conversationId.endsWith(`-${state.fail}`)) {
                        throw new Error(`provider refused ${body.conversationId}`);
                    }
                    state.roster.set(body.conversationId, { status: body.sendAfter === undefined ? `running` : `idle`, after: body.sendAfter });
                    return body.sendAfter === undefined ? { run: `started` } : { delivered: `queued` };
                }
                if (path === `/agent/stop` || path === `/agent/queue/remove`) {
                    state.stops.push(`${path} ${body.conversationId}`);
                    return {};
                }
                throw new Error(`404 ${path}`);
            },
            request: async () => new Response(),
            origin: () => undefined,
        },
        workspace: {
            repos: () => [],
            capabilities: () => [],
            onDidChange: () => ({ dispose: () => {} }),
            file: async (path: string) => files.get(path),
            write: async (path: string, content: string) => {
                files.set(path, content);
            },
        },
    } as unknown as IntenticApi;
    return state;
};

beforeEach(() => resetSandboxScope());
const scopes: { stop: () => void }[] = [];
afterEach(() => {
    while (scopes.length > 0) {
        scopes.pop()?.stop();
    }
});

const run = async (api: IntenticApi): Promise<ReturnType<typeof useRuns>> => {
    bindHost(api);
    const app = createApp({});
    app.use(VueQueryPlugin, { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) });
    const scope = effectScope();
    const result = scope.run(() => app.runWithContext(useRuns));
    if (result === undefined) {
        throw new Error(`the composable returned nothing`);
    }
    scopes.push(scope);
    for (let tick = 0; tick < 100 && result.loaded.value.state === `waiting`; tick += 1) {
        await nextTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(result.loaded.value.state, `the query never settled`).not.toBe(`waiting`);
    return result;
};

const input = (stories: readonly Story[]) => ({
    stories,
    targets: { app: `http://localhost:5173` },
    notes: { app: `Use the demo account` },
    pick: { agent: `claude`, model: `claude-sonnet-4-5` },
});

const released = (): { readonly hold: Promise<void>; readonly release: () => void } => {
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { hold, release };
};

// Starts a run and answers its id, for a test about what comes after.
const startedRun = async (runs: ReturnType<typeof useRuns>, stories: readonly Story[]): Promise<string> => {
    const runId = await runs.start(input(stories));
    expect(runId).toBeDefined();
    return runId ?? ``;
};

describe(`useRuns`, () => {
    it(`reads every selected story at launch and records the exact text handed to the agent`, async () => {
        const login = story(`login`);
        const content = `# Sign in\n\n## Acceptance criteria\n\n- The user signs in\n`;
        const test = harness({ [login.path]: content });
        const runs = await run(test.api);

        const runId = await startedRun(runs, [login]);
        const manifest = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);

        expect(manifest?.stories[0]).toMatchObject({ title: `Sign in`, content, criteria: [`The user signs in`] });
        expect(manifest?.notes).toEqual({ app: `Use the demo account` });
        expect(test.turns[0]?.prompt).toContain(content.trim());
    });

    it(`refuses before writing a manifest or spending a turn when selected story text cannot be read`, async () => {
        const test = harness({});
        const runs = await run(test.api);

        expect(await runs.start(input([story(`missing`)]))).toBeUndefined();
        expect(test.api.operations.at(RUN())?.failure?.detail).toMatch(/app\/docs\/user-stories\/missing\.md/);
        expect([...test.files.keys()].some((path) => path.endsWith(`/run.json`))).toBe(false);
        expect(test.turns).toEqual([]);
    });

    it(`keeps successful sessions, records refused ones, and retries only the missing session`, async () => {
        const login = story(`login`);
        const checkout = story(`checkout`);
        const test = harness({ [login.path]: `# login`, [checkout.path]: `# checkout` });
        const runs = await run(test.api);
        test.fail = `checkout`;

        const runId = await startedRun(runs, [login, checkout]);
        const failed = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);
        expect(failed?.launchFailures[`checkout`]).toContain(`provider refused`);
        expect(test.turns).toHaveLength(2);

        await vi.waitFor(() => expect(runs.runs.value[0]?.manifest.launchFailures[`checkout`]).toBeDefined());

        test.fail = undefined;
        await runs.retry(runId, `checkout`);
        const recovered = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);
        expect(recovered?.launchFailures).toEqual({});
        expect(test.turns).toHaveLength(3);
        expect(test.turns[2]?.conversationId).toBe(failed?.stories.find((entry) => entry.slug === `checkout`)?.conversationId);
        expect(test.turns[2]?.prompt).toContain(`Base URL: http://localhost:5173`);
        expect(test.turns[2]?.prompt).toContain(`Use the demo account`);
    });

    it(`opens four sessions, and every later one behind the one four before it, whatever becomes of that one`, async () => {
        const stories = [`a`, `b`, `c`, `d`, `e`, `f`, `g`, `h`, `i`].map(story);
        const test = harness(Object.fromEntries(stories.map(({ path, slug }) => [path, `# ${slug}`])));
        const runs = await run(test.api);
        // A refused one is nobody's to wait for: the next in its line waits for the one before it.
        test.fail = `e`;

        const runId = await startedRun(runs, stories);
        const waits = Object.fromEntries(test.turns.map(({ conversationId, sendAfter }) => [conversationId.at(-1), sendAfter?.at(-1)]));
        expect(waits).toEqual({ a: undefined, b: undefined, c: undefined, d: undefined, e: `a`, f: `b`, g: `c`, h: `d`, i: `a` });
        // Not on its work landing, which a session that only looks never has.
        expect(test.turns.every(({ sendAfter, sendAfterEnd }) => (sendAfter === undefined) === (sendAfterEnd === undefined))).toBe(true);
        await vi.waitFor(() => expect(runs.runs.value.find((row) => row.manifest.runId === runId)?.agents).toHaveLength(8));
    });

    it(`stops a run by taking back what waits, from the back, before what works is stopped`, async () => {
        const stories = [`a`, `b`, `c`, `d`, `e`, `f`].map(story);
        const test = harness(Object.fromEntries(stories.map(({ path, slug }) => [path, `# ${slug}`])));
        const runs = await run(test.api);
        const runId = await startedRun(runs, stories);
        await vi.waitFor(() => expect(runs.runs.value).toHaveLength(1));

        await runs.stop(runId);
        expect(test.stops).toEqual([
            `/agent/queue/remove xt-${runId}-f`,
            `/agent/queue/remove xt-${runId}-e`,
            ...[`a`, `b`, `c`, `d`].map((slug) => `/agent/stop xt-${runId}-${slug}`),
        ]);
        test.stops.length = 0;
        await runs.stop(runId, `b`);
        expect(test.stops).toEqual([`/agent/stop xt-${runId}-b`]);
    });

    it(`lists the run as starting the moment its manifest is written, until every session has answered, and starts no second`, async () => {
        const login = story(`login`);
        const checkout = story(`checkout`);
        const test = harness({ [login.path]: `# login`, [checkout.path]: `# checkout` });
        const runs = await run(test.api);
        const gate = released();
        test.hold = gate.hold;

        const started = runs.start(input([login, checkout]));
        await vi.waitFor(() => expect(test.turns).toHaveLength(2));
        // Listed already, as starting, with not one session answered yet.
        await vi.waitFor(() => expect(runs.runs.value[0]?.starting).toBe(true));
        // The view left and came back, or another window has it open.
        const remounted = await run(test.api);
        expect(remounted.starting.value).toBe(true);
        expect(await remounted.start(input([login]))).toBeUndefined();

        gate.release();
        await started;
        expect(test.turns).toHaveLength(2);
        expect([...test.files.keys()].filter((path) => path.endsWith(`/run.json`))).toHaveLength(1);
        await vi.waitFor(() => expect(runs.runs.value[0]).toMatchObject({ starting: false, running: true }));
        expect(runs.starting.value).toBe(false);
    });

    it(`keeps why a retry failed on its story, until it is pressed again`, async () => {
        const login = story(`login`);
        const test = harness({ [login.path]: `# login` });
        const runs = await run(test.api);
        test.fail = `login`;
        const runId = await startedRun(runs, [login]);
        await vi.waitFor(() => expect(runs.runs.value[0]?.manifest.launchFailures[`login`]).toBeDefined());

        await runs.retry(runId, `login`);
        expect(test.api.operations.at(STORY(runId, `login`))?.failure?.detail).toContain(`provider refused`);
        test.fail = undefined;
        await runs.retry(runId, `login`);
        expect(test.api.operations.at(STORY(runId, `login`))?.failure).toBeUndefined();
    });
});
