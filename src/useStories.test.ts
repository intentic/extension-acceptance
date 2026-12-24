import type { IntenticApi } from "@intentic/extension-api";
import { WorkspaceChildrenSchema, WorkspaceFileSchema, type WorkspaceTreeEntry } from "@intentic/sandbox-contract/schemas/workspace/workspace-tree";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, effectScope, nextTick, ref } from "vue";
import { bindHost } from "./host";
import { hostQuery } from "./hostQuery.testing";
import { useStories } from "./useStories";

// Pins that vue-query's useQuery subscribes synchronously, so queryFn runs before the rest of the composable body is
// evaluated; a helper declared below the query TDZs at runtime despite typechecking.

const routes = (json: Readonly<Record<string, unknown>>): IntenticApi => {
    const answer = async (path: string) => {
        const hit = json[path];
        if (hit === undefined) {
            throw new Error(`404 ${path}`);
        }
        return hit;
    };
    return {
        sandbox: {
            key: (...parts: readonly string[]) => [`sandbox`, ...parts],
            reachable: () => true,
            query: hostQuery,
            json: answer,
            rpc: {
                workspace: { children: async ({ path }: { path: string }) => await answer(`/workspace/children?path=${encodeURIComponent(path)}`) },
            },
            request: async () => new Response(),
            origin: () => undefined,
        },
        workspace: {
            repos: () => [
                {
                    repo: `app`,
                    hasPanel: true,
                    installed: true,
                    userStories: true,
                    deployConfig: false,
                    desiredState: false,
                    directoryUi: false,
                    monorepo: false,
                    vitest: false,
                    docs: false,
                },
            ],
            capabilities: () => [],
            onDidChange: () => ({ dispose: () => {} }),
            // Fakes the host's file reader; absent reads as undefined rather than throwing.
            file: async (path: string) => {
                const hit = json[`/workspace/file?path=${encodeURIComponent(path)}`];
                const answer = hit === undefined ? undefined : WorkspaceFileSchema.parse(hit);
                return answer?.present === true ? answer.content : undefined;
            },
        },
    } as unknown as IntenticApi;
};

// Fixtures parse through the same schemas the readers use, so a missing field fails here, not silently.
const children = (path: string, entries: readonly WorkspaceTreeEntry[]) =>
    [`/workspace/children?path=${encodeURIComponent(path)}`, WorkspaceChildrenSchema.parse({ entries, hidden: 0 })] as const;
const file = (path: string, content: string) =>
    [
        `/workspace/file?path=${encodeURIComponent(path)}`,
        WorkspaceFileSchema.parse({ present: true, path, content, size: content.length, offset: 0, bytes: content.length, shared: true }),
    ] as const;

// Runs the composable inside an app context and effect scope, like the view does; waits for the read to settle
// rather than a fixed tick count.
const run = async (api: IntenticApi): Promise<ReturnType<typeof useStories>> => await runWith(api, useStories);

const runWith = async <T extends Pick<ReturnType<typeof useStories>, "loaded">>(api: IntenticApi, setup: () => T): Promise<T> => {
    bindHost(api);
    const app = createApp({});
    app.use(VueQueryPlugin, { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) });
    const scope = effectScope();
    const result = scope.run(() => app.runWithContext(setup));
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

const scopes: { stop: () => void }[] = [];
afterEach(() => {
    while (scopes.length > 0) {
        scopes.pop()?.stop();
    }
});

describe(`useStories`, () => {
    it(`reads the workspace on its first fetch, which vue-query runs inside useQuery, before the rest of the composable exists`, async () => {
        const api = routes(
            Object.fromEntries([
                children(`app/docs/user-stories`, [{ name: `01-sign-in.md`, path: `app/docs/user-stories/01-sign-in.md`, type: `file` }]),
                file(`app/docs/user-stories/01-sign-in.md`, `# Sign in with Google\n\n## Acceptance criteria\n\n- The button is on the page\n`),
            ]),
        );

        const { stories, contents, error } = await run(api);

        expect(error.value).toBeUndefined();
        expect(stories.value.map((story) => story.title)).toEqual([`Sign in with Google`]);
        expect(contents.value[`app/docs/user-stories/01-sign-in.md`]).toContain(`The button is on the page`);
    });

    it(`treats a repo with no stories directory as empty rather than an error`, async () => {
        const { stories, error } = await run(routes(Object.fromEntries([children(`app/docs/user-stories`, [])])));

        expect(error.value).toBeUndefined();
        expect(stories.value).toEqual([]);
    });

    it(`surfaces a refused workspace read instead of presenting it as an empty story list`, async () => {
        const { stories, error } = await run(routes({}));

        expect(error.value).toContain(`404 /workspace/children`);
        expect(stories.value).toEqual([]);
    });

    // Its row drew the placeholder for good: nothing ever read a file past the bound.
    it(`reads a story past the prefetch bound once it is opened, and only then`, async () => {
        const at = (index: number) => `app/docs/user-stories/${String(index).padStart(3, `0`)}-story.md`;
        const all = Array.from({ length: 202 }, (_, index) => at(index));
        const api = routes(
            Object.fromEntries([
                children(`app/docs/user-stories`, all.map((path) => ({ name: path.split(`/`).pop() ?? path, path, type: `file` }))),
                ...all.map((path) => file(path, `# Story in ${path}\n`)),
            ]),
        );
        const reads: string[] = [];
        const { file: answer } = api.workspace;
        api.workspace.file = async (path) => {
            reads.push(path);
            return await answer(path);
        };
        const opened = ref<string | undefined>(at(0));
        const { unread, open } = await runWith(api, () => {
            const state = useStories();
            return { ...state, open: state.useStoryText(() => opened.value) };
        });
        expect(unread.value).toBe(2);
        expect(open.text.value).toBe(`# Story in ${at(0)}\n`);
        expect(reads).not.toContain(at(201));

        opened.value = at(201);
        for (let tick = 0; tick < 100 && open.text.value === undefined; tick += 1) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(open.text.value).toBe(`# Story in ${at(201)}\n`);
        expect(open.error.value).toBeUndefined();
        expect(reads.filter((path) => path === at(201))).toEqual([at(201)]);
        expect(reads).not.toContain(at(200));
    });
});
