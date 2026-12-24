import { errorMessage } from "@intentic/base/errors";
import { operationKey, type OperationNotice, type OperationReport, sandboxScopeGuard } from "@intentic/extension-api";
import type { AgentRunPick } from "@intentic/sandbox-contract/schemas/agent";
import type { AgentSummary } from "@intentic/sandbox-contract/schemas/agents";
import { AgentsListSchema } from "@intentic/sandbox-contract/schemas/agents-list";
import { BrowsersListSchema } from "@intentic/sandbox-contract/schemas/terminal";
import { WorkspaceChildrenSchema } from "@intentic/sandbox-contract/schemas/workspace/workspace-tree";
import { browserSessionName } from "@intentic/sandbox-contract/session-names";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, type Ref, watch } from "vue";
import { briefFor } from "./brief";
import { host } from "./host";
import {
    AT_ONCE,
    isLive,
    isWaiting,
    parseManifest,
    parseResult,
    reportPath,
    resultPath,
    type RunManifest,
    runIdAt,
    runManifestOf,
    runManifestPath,
    RUNS_DIR,
    SCAN_RUNS,
    type StoryResult,
    type Verdict,
} from "./runs";
import { criteriaOf, type Story, targetKeyOf, titleOf } from "./stories";

// A test session is an isolated fleet agent (POST /agent, a derived conversationId, isolated:true); this extension owns
// no session machinery, since the fleet's worktree, status, cost and transcript already exist. `bypassPermissions`,
// since an unattended fan-out can't answer a permission card. Live status joins GET /agents by conversation id prefix,
// never stored.

const POLL_MS = 3000;

// What this view presses, as the sandbox's operations: busy in every window, and what one failed with is kept until read.
// Run, which ends in the run's id and says that id while its sessions are still being opened.
export const RUN = operationKey<string, OperationNotice, { readonly runId: string }>()(() => `run`);
// A run's Stop, and one of its stories' Retry or Stop beneath it.
export const RUN_STOP = operationKey<void>()((runId: string) => `runs/${runId}`);
export const STORY = operationKey<void>()((runId: string, slug: string) => `runs/${runId}/${slug}`);

const launchError = (reason: unknown): string => {
    const message = errorMessage(reason);
    return message === `` ? `The session could not be started.` : message;
};

export interface RunRow {
    readonly manifest: RunManifest;
    readonly agents: readonly AgentSummary[];
    // Some session of it works, or waits to.
    readonly running: boolean;
    // Its sessions are still being opened, by this window or another.
    readonly starting: boolean;
}

// A persisted refusal means "not started" only while the fleet has no matching session; this also covers Retry's narrow
// success-before-write window, since a live session is the stronger fact.
export const launchFailureOf = (run: Pick<RunRow, "manifest" | "agents">, slug: string): string | undefined => {
    const failure = run.manifest.launchFailures[slug];
    if (failure === undefined) {
        return undefined;
    }
    const conversationId = run.manifest.stories.find((story) => story.slug === slug)?.conversationId;
    return run.agents.some((agent) => agent.id === conversationId) ? undefined : failure;
};

export interface StoryOutcome {
    readonly result?: StoryResult;
    readonly report?: string;
    readonly invalidResult?: boolean;
}

// The live Chromium a test session is driving, when there is one to watch.
export interface LiveBrowser {
    // The tmux-listed session name, what api.terminal.open is handed.
    readonly session: string;
    // The page it's on right now, straight off the daemon's listing.
    readonly url?: string | undefined;
}

export interface StartRunInput {
    readonly stories: readonly Story[];
    // The app under test per story group (targetKeyOf), so a repo serving several apps points each group at its own
    // server.
    readonly targets: Readonly<Record<string, string>>;
    // Each repo's docs/user-stories/.acceptance.md, keyed by repo name.
    readonly notes: Readonly<Record<string, string>>;
    // What every session opens on, as the run button resolved it: the pair, and the account, harness, tier,
    // thinking and speed configured with it. Recorded on the manifest, so Retry launches the same run.
    readonly pick: NonNullable<AgentRunPick>;
}

export function useRuns() {
    const api = host();
    const queryClient = useQueryClient();
    const runsKey = computed(() => api.sandbox.key(`acceptance`, `runs`));
    const agentsKey = computed(() => api.sandbox.key(`acceptance`, `agents`));

    const runsQuery = useQuery({
        queryKey: runsKey,
        enabled: computed(() => api.sandbox.reachable()),
        queryFn: async (): Promise<RunManifest[]> => {
            // No runs directory yet is the ordinary first state, not an error.
            const listing = await api.sandbox.json(`/workspace/children?path=${encodeURIComponent(RUNS_DIR)}`);
            const dirs = WorkspaceChildrenSchema.parse(listing).entries.filter((entry) => entry.type === `dir`);
            const manifests = await Promise.all(dirs.map(async (entry) => await api.workspace.file(`${entry.path}/run.json`)));
            return manifests
                .flatMap((text) => (text === undefined ? [] : [parseManifest(text)]))
                .flatMap((manifest) => (manifest === undefined ? [] : [manifest]))
                .toSorted((left, right) => right.createdAt - left.createdAt);
        },
    });

    const readRoster = async (): Promise<readonly AgentSummary[]> => AgentsListSchema.parse(await api.sandbox.json(`/agents`)).agents;

    // The fleet roster, polled only while some run has work in flight; GET /agents is the whole fleet, the per-run join
    // happens below.
    const conversationIds = computed(() => new Set((runsQuery.data.value ?? []).flatMap((run) => run.stories.map((story) => story.conversationId))));
    const agentsQuery = useQuery({
        queryKey: agentsKey,
        enabled: computed(() => api.sandbox.reachable() && conversationIds.value.size > 0),
        queryFn: async (): Promise<readonly AgentSummary[]> => await readRoster(),
        refetchInterval: (state) =>
            (state.state.data ?? []).some((agent) => conversationIds.value.has(agent.id) && (isLive(agent) || isWaiting(agent))) ? POLL_MS : false,
    });

    const refresh = async (): Promise<void> => {
        await Promise.all([queryClient.invalidateQueries({ queryKey: runsKey.value }), queryClient.invalidateQueries({ queryKey: agentsKey.value })]);
    };

    // Run waits while any run is being started, here or in another window, whose sessions this one reads once it is over.
    const { busy: starting, progress: opening } = api.operations.use(RUN());
    watch(starting, (now) => {
        if (!now) {
            void refresh();
        }
    });

    const agentsById = computed(() => new Map((agentsQuery.data.value ?? []).map((agent) => [agent.id, agent])));
    const runs = computed<RunRow[]>(() =>
        (runsQuery.data.value ?? []).map((manifest) => {
            const agents = manifest.stories.flatMap((story) => {
                const agent = agentsById.value.get(story.conversationId);
                return agent === undefined ? [] : [agent];
            });
            return {
                manifest,
                agents,
                running: agents.some((agent) => isLive(agent) || isWaiting(agent)),
                starting: starting.value && opening.value?.runId === manifest.runId,
            };
        }),
    );

    const live = computed<boolean>(() => runs.value.some((run) => run.running));

    // The supervision seam: a session's Chromium already streams into the Browsers area over CDP. The join (roster to
    // sessionId to browserSessionName to live listing) is checked against the listing, not derived blind, since a
    // session exists only after the first browser call.
    const browsersQuery = useQuery({
        queryKey: computed(() => api.sandbox.key(`acceptance`, `browsers`)),
        enabled: computed(() => api.sandbox.reachable() && live.value),
        refetchInterval: () => (live.value ? POLL_MS : false),
        queryFn: async (): Promise<Readonly<Record<string, string | undefined>>> =>
            Object.fromEntries(
                BrowsersListSchema.parse(await api.sandbox.json(`/system/browsers`))
                    .sessions.filter((session) => session.running)
                    // The page the agent is on right now, the same one its own view opens onto.
                    .map((session) => [session.name, session.pages.find((page) => page.active)?.url] as const),
            ),
    });

    const browsers = computed<Readonly<Record<string, LiveBrowser>>>(() => {
        const listed = browsersQuery.data.value ?? {};
        return Object.fromEntries(
            (agentsQuery.data.value ?? []).flatMap((agent) => {
                const session = agent.sessionId === undefined ? undefined : browserSessionName(agent.sessionId);
                return session === undefined || !(session in listed) ? [] : [[agent.id, { session, url: listed[session] }] as const];
            }),
        );
    });

    // Verdicts only (not the report or steps) for the newest SCAN_RUNS runs, the same bound the rail badge scans under,
    // so the tile and the list can never disagree. A run past that bound shows no verdict here until it's opened.
    const scanned = computed<readonly RunManifest[]>(() => (runsQuery.data.value ?? []).slice(0, SCAN_RUNS));
    const verdictsQuery = useQuery({
        queryKey: computed(() => api.sandbox.key(`acceptance`, `verdicts`, scanned.value.map((run) => run.runId).join(`,`))),
        enabled: computed(() => api.sandbox.reachable() && scanned.value.length > 0),
        refetchInterval: () => (live.value ? POLL_MS : false),
        queryFn: async (): Promise<Record<string, Record<string, Verdict>>> =>
            Object.fromEntries(
                await Promise.all(
                    scanned.value.map(async (run) => {
                        const results = await Promise.all(
                            run.stories.map(
                                async (story) =>
                                    [
                                        story.slug,
                                        parseResult((await api.workspace.file(resultPath(run.runId, story.slug))) ?? ``, story)?.verdict,
                                    ] as const,
                            ),
                        );
                        // The run's own key exists even with no results yet, so "nothing written" and "too old to read"
                        // stay distinct answers.
                        return [
                            run.runId,
                            Object.fromEntries(results.flatMap(([slug, verdict]) => (verdict === undefined ? [] : [[slug, verdict] as const]))),
                        ] as const;
                    }),
                ),
            ),
    });

    // One run's artifacts, read only for the run being looked at, so a workspace with fifty runs costs nothing to
    // browse until one is opened; re-read on the same interval as the roster while live.
    const useRunOutcomes = (runId: Ref<string | undefined>) =>
        useQuery({
            queryKey: computed(() => api.sandbox.key(`acceptance`, `outcomes`, runId.value ?? ``)),
            enabled: computed(() => api.sandbox.reachable() && runId.value !== undefined),
            refetchInterval: () => (runs.value.find((run) => run.manifest.runId === runId.value)?.running === true ? POLL_MS : false),
            queryFn: async (): Promise<Record<string, StoryOutcome>> => {
                const id = runId.value;
                const manifest = runsQuery.data.value?.find((run) => run.runId === id);
                if (id === undefined || manifest === undefined) {
                    return {};
                }
                const outcomes = await Promise.all(
                    manifest.stories.map(async (story) => {
                        const [result, report] = await Promise.all([
                            api.workspace.file(resultPath(id, story.slug)),
                            api.workspace.file(reportPath(id, story.slug)),
                        ]);
                        const parsed = result === undefined ? undefined : parseResult(result, story);
                        return [
                            story.slug,
                            {
                                ...(parsed === undefined ? {} : { result: parsed }),
                                ...(result !== undefined && parsed === undefined ? { invalidResult: true } : {}),
                                ...(report === undefined ? {} : { report }),
                            },
                        ] as const;
                    }),
                );
                return Object.fromEntries(outcomes);
            },
        });

    const post = async (path: string, body: object): Promise<void> => {
        await api.sandbox.json(path, { method: `POST`, headers: { "content-type": `application/json` }, body: JSON.stringify(body) });
    };

    // Writes the manifest before fanning out turns: a turn started with nothing on disk describing it is unrecoverable,
    // while a manifest with no turns behind it just needs a retry. `after` is the session of the run this one waits for: the
    // sandbox starts it once that one has ended, however it ended, with every window closed and across a restart.
    const launch = async (manifest: RunManifest, story: RunManifest["stories"][number], after?: string): Promise<void> => {
        const brief = briefFor({
            story,
            runId: manifest.runId,
            baseUrl: manifest.targets[targetKeyOf(story)] ?? ``,
            projectNotes: manifest.notes[story.repo],
        });
        const body = {
            prompt: brief,
            title: `Acceptance: ${story.title}`.slice(0, 80),
            conversationId: story.conversationId,
            isolated: true,
            permissionMode: `bypassPermissions`,
            // Unattended like every surface-started run, but the tier is a per-run spend decision here, since one run
            // fans a session out per story.
            unattended: true,
            // Which of the owner's model lists pays for it (Sandbox / Agent / Models).
            runRole: `acceptance-run`,
            // Spread verbatim: the pick's fields ARE the turn's (contract AgentRunPickSchema).
            ...manifest.pick,
            ...(after === undefined ? {} : { sendAfter: after, sendAfterEnd: true }),
        };
        await post(`/agent`, body);
    };

    // Opens a run's sessions in AT_ONCE lines, each behind the last one opened in its own, and answers why any was refused.
    const launchAll = async (manifest: RunManifest, current: () => boolean): Promise<Readonly<Record<string, string>>> => {
        const failures: Record<string, string> = {};
        const lines = Array.from({ length: AT_ONCE }, (_, line) => manifest.stories.filter((_story, index) => index % AT_ONCE === line));
        await Promise.all(
            lines.map(async (stories) => {
                let before: string | undefined;
                for (const story of stories) {
                    try {
                        // A sandbox switch meanwhile would open the rest in the one the reader just moved to.
                        if (!current()) {
                            throw new Error(`The sandbox changed before this session was opened.`);
                        }
                        await launch(manifest, story, before);
                        before = story.conversationId;
                    } catch (error) {
                        failures[story.slug] = launchError(error);
                    }
                }
            }),
        );
        return failures;
    };

    const launchRun = async (input: StartRunInput, report: OperationReport<{ readonly runId: string }>): Promise<string> => {
        const current = sandboxScopeGuard();
        const createdAt = Date.now();
        const runId = runIdAt(createdAt);
        // Every selected story is read here, at the run's own point in time, unlike the list's bounded prefetch;
        // missing text refuses before any turn is created.
        const snapshots = await Promise.all(
            input.stories.map(async (story) => {
                const content = await api.workspace.file(story.path);
                if (content === undefined) {
                    throw new Error(`Could not read ${story.path}; no acceptance sessions were started.`);
                }
                return { ...story, title: titleOf(story.path, content), content, criteria: criteriaOf(content) };
            }),
        );
        const manifest = runManifestOf({
            runId,
            createdAt,
            targets: input.targets,
            notes: input.notes,
            pick: input.pick,
            stories: snapshots,
        });
        await api.workspace.write(runManifestPath(runId), JSON.stringify(manifest, null, 2));
        // The manifest is the run's truth, so it is listed (as starting) at once, here as in every other window, rather
        // than only once every session has answered.
        report.progress({ runId });
        void queryClient.invalidateQueries({ queryKey: runsKey.value });
        const launchFailures = await launchAll(manifest, current);
        if (current() && Object.keys(launchFailures).length > 0) {
            await api.workspace.write(runManifestPath(runId), JSON.stringify({ ...manifest, launchFailures }, null, 2));
        }
        return runId;
    };

    // Answers the run's id, or undefined when it did not start: a press while another is still opening its sessions, here or
    // in another window, starts nothing, and what a failed one said stays with the operation. A session refused is no
    // failure of the press: its story says so, with a Retry.
    const start = async (input: StartRunInput): Promise<string | undefined> => {
        const started = await api.operations.start(RUN(), {
            what: `Starting an acceptance run`,
            failed: `The run did not start`,
            // Its end well is the run itself, shown in the view and on the agents board.
            quietWhen: () => true,
            record: {},
            task: async (report) => await launchRun(input, report),
        });
        return started.kind === `ran` ? started.run.value : undefined;
    };

    const retry = async (runId: string, slug: string): Promise<void> => {
        const manifest = runsQuery.data.value?.find((run) => run.runId === runId);
        const story = manifest?.stories.find((entry) => entry.slug === slug);
        if (manifest === undefined || story === undefined || manifest.launchFailures[slug] === undefined) {
            return;
        }
        const { [slug]: _was, ...others } = manifest.launchFailures;
        const keep = async (launchFailures: RunManifest["launchFailures"]): Promise<void> => {
            await api.workspace.write(runManifestPath(runId), JSON.stringify({ ...manifest, launchFailures }, null, 2));
        };
        await api.operations.start(STORY(runId, slug), {
            what: `Starting the session for ${story.title}`,
            failed: `The session for ${story.title} did not start`,
            quietWhen: () => true,
            // A second session on the same story from another window would land in the first one's conversation.
            record: {},
            task: async () => {
                // Scoped to the provider call alone, so a storage failure after a successful launch isn't rewritten as a
                // refused session.
                try {
                    await launch(manifest, story);
                } catch (error) {
                    await keep({ ...others, [slug]: launchError(error) });
                    throw error;
                }
                await keep(others);
            },
        });
        await refresh();
    };

    // Stops a session, or takes it back while it still waits; it goes with its only message.
    const stopSession = async (agent: AgentSummary): Promise<void> => {
        if (!isWaiting(agent)) {
            await post(`/agent/stop`, { conversationId: agent.id });
            return;
        }
        for (const { id, revision } of agent.queue?.items ?? []) {
            await post(`/agent/queue/remove`, { conversationId: agent.id, id, revision });
        }
    };

    // Stops one story's session, or every one of the run's without a `slug`. On the roster as it is now, since a waiting one
    // may have started since it was last read. What waits goes first and from the back: a session taken back or stopped lets
    // the one behind it start.
    const stop = async (runId: string, slug?: string): Promise<void> => {
        const stories = runsQuery.data.value?.find((run) => run.runId === runId)?.stories.filter((story) => slug === undefined || story.slug === slug) ?? [];
        await api.operations.start(slug === undefined ? RUN_STOP(runId) : STORY(runId, slug), {
            what: slug === undefined ? `Stopping an acceptance run` : `Stopping the session for ${stories[0]?.title ?? slug}`,
            failed: slug === undefined ? `Not every session of the run could be stopped` : `The session could not be stopped`,
            quietWhen: () => true,
            task: async () => {
                const roster = new Map((await readRoster()).map((agent) => [agent.id, agent]));
                const agents = stories.flatMap((story) => roster.get(story.conversationId) ?? []);
                for (const agent of agents.filter(isWaiting).toReversed()) {
                    await stopSession(agent);
                }
                await Promise.all(agents.filter(isLive).map(stopSession));
            },
        });
        await refresh();
    };

    return {
        runs,
        // Keyed by conversationId; a row checks `browsers[story.conversationId]` to show its Watch button.
        browsers,
        // runId -> slug -> verdict for the newest SCAN_RUNS runs; an absent runId was never read, a present one with no
        // slug entry has no result yet.
        verdicts: computed<Readonly<Record<string, Readonly<Record<string, Verdict>>>>>(() => verdictsQuery.data.value ?? {}),
        error: computed(
            () =>
                runsQuery.error.value?.message ??
                agentsQuery.error.value?.message ??
                browsersQuery.error.value?.message ??
                verdictsQuery.error.value?.message,
        ),
        // isPending, not isLoading: true even while `enabled` still gates the fetch on the sandbox handshake, so that window
        // reads as loading rather than as "nothing has been tested yet".
        isPending: runsQuery.isPending,
        // A run is being started, here or in another window; Run waits for it.
        starting,
        start,
        retry,
        stop,
        useRunOutcomes,
    };
}
