import type { IntenticApi } from "@intentic/extension-api";
import { AgentsListSchema, StartedTurnSchema, WorkspaceChildrenSchema } from "@intentic/sandbox-contract";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, effectScope, nextTick } from "vue";
import { bindHost } from "./host";
import { parseManifest, runManifestPath } from "./runs";
import type { Story } from "./stories";
import { startFailure, useRuns } from "./useRuns";

const story = (slug: string): Story => ({
    repo: `app`,
    path: `app/docs/user-stories/${slug}.md`,
    slug,
    title: slug,
    group: ``,
});

interface Harness {
    api: IntenticApi;
    readonly files: Map<string, string>;
    readonly turns: { readonly conversationId: string; readonly prompt: string }[];
    fail: string | undefined;
    // Every POST /agent waits on this while it is set, to look at a run halfway through its start.
    hold: Promise<void> | undefined;
}

const harness = (stories: Readonly<Record<string, string>>): Harness => {
    const files = new Map(Object.entries(stories));
    const turns: { conversationId: string; prompt: string }[] = [];
    const state: Harness = {
        files,
        turns,
        fail: undefined,
        hold: undefined,
        api: undefined as unknown as IntenticApi,
    };
    state.api = {
        sandbox: {
            key: (...parts: readonly string[]) => [`sandbox`, ...parts],
            reachable: () => true,
            json: async (path: string, init?: RequestInit) => {
                if (path.startsWith(`/workspace/children`)) {
                    const entries = [...files.keys()]
                        .filter((file) => file.endsWith(`/run.json`))
                        .map((file) => {
                            const dir = file.slice(0, -`/run.json`.length);
                            return { name: dir.split(`/`).at(-1) ?? dir, path: dir, type: `dir` as const };
                        });
                    return WorkspaceChildrenSchema.parse({ entries, hidden: 0 });
                }
                if (path === `/agents`) {
                    return AgentsListSchema.parse({ agents: [] });
                }
                if (path === `/agent` && init?.method === `POST`) {
                    const body = JSON.parse(String(init.body)) as { conversationId: string; prompt: string };
                    turns.push(body);
                    await state.hold;
                    if (state.fail !== undefined && body.conversationId.endsWith(`-${state.fail}`)) {
                        throw new Error(`provider refused ${body.conversationId}`);
                    }
                    return StartedTurnSchema.parse({ run: `started` });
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
    for (let tick = 0; tick < 100 && result.isPending.value; tick += 1) {
        await nextTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(result.isPending.value, `the query never settled`).toBe(false);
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

const settle = async (): Promise<void> => {
    for (let tick = 0; tick < 20; tick += 1) {
        await nextTick();
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
};

describe(`useRuns`, () => {
    it(`reads every selected story at launch and records the exact text handed to the agent`, async () => {
        const login = story(`login`);
        const content = `# Sign in\n\n## Acceptance criteria\n\n- The user signs in\n`;
        const test = harness({ [login.path]: content });
        const runs = await run(test.api);

        const runId = await runs.start(input([login]));
        const manifest = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);

        expect(manifest?.stories[0]).toMatchObject({ title: `Sign in`, content, criteria: [`The user signs in`] });
        expect(manifest?.notes).toEqual({ app: `Use the demo account` });
        expect(test.turns[0]?.prompt).toContain(content.trim());
    });

    it(`refuses before writing a manifest or spending a turn when selected story text cannot be read`, async () => {
        const test = harness({});
        const runs = await run(test.api);

        await expect(runs.start(input([story(`missing`)]))).rejects.toThrow(/app\/docs\/user-stories\/missing\.md/);
        expect([...test.files.keys()].some((path) => path.endsWith(`/run.json`))).toBe(false);
        expect(test.turns).toEqual([]);
    });

    it(`keeps successful sessions, records refused ones, and retries only the missing session`, async () => {
        const login = story(`login`);
        const checkout = story(`checkout`);
        const test = harness({ [login.path]: `# login`, [checkout.path]: `# checkout` });
        const runs = await run(test.api);
        test.fail = `checkout`;

        const runId = await runs.start(input([login, checkout]));
        const failed = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);
        expect(failed?.launchFailures[`checkout`]).toContain(`provider refused`);
        expect(test.turns).toHaveLength(2);

        test.fail = undefined;
        await runs.retry(runId, `checkout`);
        const recovered = parseManifest(test.files.get(runManifestPath(runId)) ?? ``);
        expect(recovered?.launchFailures).toEqual({});
        expect(test.turns).toHaveLength(3);
        expect(test.turns[2]?.conversationId).toBe(failed?.stories.find((entry) => entry.slug === `checkout`)?.conversationId);
        expect(test.turns[2]?.prompt).toContain(`Base URL: http://localhost:5173`);
        expect(test.turns[2]?.prompt).toContain(`Use the demo account`);
    });
    it(`lists the run as starting the moment its manifest is written, until every session has answered`, async () => {
        const login = story(`login`);
        const checkout = story(`checkout`);
        const test = harness({ [login.path]: `# login`, [checkout.path]: `# checkout` });
        const runs = await run(test.api);
        const gate = released();
        test.hold = gate.hold;

        const started = runs.start(input([login, checkout]));
        await vi.waitFor(() => expect(test.turns).toHaveLength(2));
        await vi.waitFor(() => expect(runs.runs.value).toHaveLength(1));
        // Listed already, as starting, with not one session answered yet.
        expect(runs.runs.value[0]?.starting).toBe(true);
        expect(runs.starting.value).toBe(true);

        gate.release();
        const runId = await started;
        await settle();
        expect(parseManifest(test.files.get(runManifestPath(runId)) ?? ``)).not.toHaveProperty(`launching`);
        expect(runs.runs.value[0]?.starting).toBe(false);
        expect(runs.starting.value).toBe(false);
    });

    it(`refuses a second start while the first is still opening its sessions, from any mount`, async () => {
        const login = story(`login`);
        const test = harness({ [login.path]: `# login` });
        const runs = await run(test.api);
        const gate = released();
        test.hold = gate.hold;

        const first = runs.start(input([login]));
        await vi.waitFor(() => expect(test.turns).toHaveLength(1));
        // The view left and came back: a fresh mount of the composable, the same window.
        const remounted = await run(test.api);
        expect(remounted.starting.value).toBe(true);
        await expect(remounted.start(input([login]))).rejects.toThrow(/already starting/);

        gate.release();
        await first;
        expect(test.turns).toHaveLength(1);
        expect([...test.files.keys()].filter((path) => path.endsWith(`/run.json`))).toHaveLength(1);
    });

    it(`keeps a failed start's reason at module scope, for whichever mount reads it next`, async () => {
        const test = harness({});
        const runs = await run(test.api);

        await expect(runs.start(input([story(`missing`)]))).rejects.toThrow();
        expect(startFailure.value).toMatch(/app\/docs\/user-stories\/missing\.md/);

        const login = story(`login`);
        test.files.set(login.path, `# login`);
        await (await run(test.api)).start(input([login]));
        expect(startFailure.value).toBeUndefined();
    });
});
