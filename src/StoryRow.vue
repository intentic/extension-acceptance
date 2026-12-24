<script setup lang="ts">
import { errorMessage } from "@intentic/base/errors";
import { useLoaded } from "@intentic/extension-api";
import {
    Await,
    Button,
    Checkbox,
    DisclosureRow,
    Icon,
    MarkdownDocument,
    Notice,
    noticeOf,
    StatusBadge,
    type StatusVariant,
} from "@intentic/extension-ui";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { criteriaOf, newStoryCaret, type Story } from "./stories";

// The row is the editor, not a modal: expand in place, save as you type, no Save/Cancel, since the file in the repo is
// the story. Edited as raw markdown on <MarkdownDocument>, not a form of parsed parts, which silently dropped anything
// it didn't recognize. `criteriaOf` still counts `## Acceptance criteria`; editing only ever renames the heading, never
// moves the file.

const { story, content, expanded, status, autofocus, selected, save, remove } = defineProps<{
    story: Story;
    // The file's text as last read, loaded into the draft only when the row opens, so this row's own save-triggered
    // refetch never yanks text from under the cursor.
    content?: string | undefined;
    expanded: boolean;
    // What the latest run said about this story, when it covered it.
    status?: { readonly label: string; readonly variant: StatusVariant } | undefined;
    // Just created by the composer: opens with the caret at the end, so the author keeps typing.
    autofocus?: boolean;
    // Ticked for the next run; an untouched list runs everything (RunControls), so unticked isn't excluded until
    // something else is ticked.
    selected: boolean;
    save: (input: { readonly path: string; readonly markdown: string }) => Promise<void>;
    remove: (path: string) => Promise<void>;
}>();
const emit = defineEmits<{ toggle: []; select: [boolean]; run: [] }>();

const HINT =
    `# Sign in with an email address\n\n` +
    `As a returning visitor, I want to sign in with my email and password so that I reach my own workspace.\n\n` +
    `What the user is trying to do, where they start, and what counts as success. Handed to the agent verbatim: a ` +
    `test login or a fixture it needs belongs here.\n\n` +
    `## Acceptance criteria\n\n` +
    `- A wrong password shows an error and keeps the email field filled\n`;

const draft = ref(``);
// What the file said when this row last wrote or read it; the document surface diffs against this to decide if anything
// needs saving, so reading a story never dirties it.
const written = ref(``);
// Whether the file's text has actually arrived; the document doesn't render until it has, or the caret lands wrong and
// a non-empty file flashes blank.
const loaded = ref(false);
// The same, as the drawer's wait. Kept out of the list's own (`join`), which is ready with its rows, not with their text.
const drawer = useLoaded(
    () => ({ data: loaded.value ? true : undefined, error: undefined, fetching: expanded && !loaded.value, wanted: expanded }),
    { join: false },
);
const saving = ref(false);
const failure = ref<string | undefined>(undefined);
const confirmRemove = ref(false);
// Per story, since each file is its own length: what the document stands in as while its text is on the way. None for a
// just-created one: a remembered look (a deleted story's, at the same path) mounts the document covered, and a covered
// document cannot take the caret.
const imprint = computed(() => (autofocus === true ? undefined : `acceptance.story:${story.path}`));
const fileName = computed(() => story.path.split(`/`).pop());

// What the collapsed row counts and the run is graded against, over whichever copy of the file is currently the truth.
const authored = computed<number>(() => criteriaOf(expanded ? draft.value : content).length);
// For a brand-new story, the caret goes into the empty bullet newStoryMarkdown ends with; read once, when the surface mounts.
const caretAt = computed<number | undefined>(() => (autofocus === true ? newStoryCaret(draft.value) : undefined));

// Loads on expand, and again if the text arrives late (the composer's just-created path, a story past the list's prefetch
// bound); never over an edit in progress (`draft !== written`), since this row's own save triggers the refetch that would
// otherwise land mid-type. An empty file is one that has arrived.
watch(
    [() => expanded, () => content],
    ([open, text]) => {
        if (!open) {
            return;
        }
        confirmRemove.value = false;
        if (text === undefined || draft.value !== written.value) {
            return;
        }
        loaded.value = true;
        if (text === written.value) {
            return;
        }
        failure.value = undefined;
        draft.value = text;
        written.value = text;
    },
    { immediate: true },
);

const commit = async (markdown: string): Promise<void> => {
    // An empty document is a pause, not a save, since a blank title would overwrite an existing file's heading.
    if (markdown.trim() === ``) {
        return;
    }
    saving.value = true;
    try {
        await save({ path: story.path, markdown });
        written.value = markdown;
        failure.value = undefined;
    } catch (error) {
        failure.value = errorMessage(error);
    } finally {
        saving.value = false;
    }
};

const discard = async (): Promise<void> => {
    failure.value = undefined;
    try {
        await remove(story.path);
    } catch (error) {
        failure.value = errorMessage(error);
        confirmRemove.value = false;
    }
};

// Closing, navigating away, or unmounting all reach the document's own flush first; this only stops a mid-save row from
// reporting into a dead component.
onBeforeUnmount(() => (saving.value = false));
</script>

<template>
    <!-- The document opens as a `drawer`: its own heading and margins, not a fact hanging off the row's title. -->
    <DisclosureRow density="compact" body="drawer" :open="expanded" @update:open="emit(`toggle`)">
        <!-- The selection checkbox stays outside the row button. -->
        <template #before>
            <Checkbox
                :model-value="selected"
                binary
                size="small"
                class="ui-checkbox-quiet ml-4"
                :aria-label="`Run ${story.title}`"
                @update:model-value="emit(`select`, $event === true)"
            />
        </template>

        <template #title>
            <!-- Open, the document below already carries the title, so the row shows the file path instead of repeating it. -->
            <span v-if="expanded" class="block min-w-0 truncate font-mono text-2xs font-normal text-subtle">{{ story.path }}</span>
            <!-- Story rows use the shared scanned-list surface and hover state. -->
            <span v-else class="block min-w-0 truncate font-normal text-content/80 group-hover:text-content">{{ story.title }}</span>
        </template>

        <!-- Verdict precedes the count, which uses a fixed-width trailing cell. -->
        <template #meta>
            <StatusBadge v-if="status" :variant="status.variant" :label="status.label" size="xs" />
            <!-- Criteria are a story's readiness, not its correctness; a story with none still runs. -->
            <span class="w-20 shrink-0 text-right">{{ authored === 0 ? `no criteria` : `${authored} criteria` }}</span>
        </template>

        <!-- Report details use the shared measured column, not row padding. -->
        <template #below>
            <!-- Escape closes the row, which unmounts the document and triggers its own flush, so leaving never loses an edit. -->
            <div class="pt-2 sm:px-2" @keydown.esc="emit(`toggle`)">
                <div class="max-w-read px-2" style="--prose-measure: 68ch">
                    <!-- The document as it last looked here while its text is on the way, not a sentence in its place; a hand-drawn
                         one (title, prose, the criteria) until it has been seen once. Sized to the document's own minimum height, so
                         the drawer doesn't jump when the text lands. -->
                    <Await :of="drawer" :imprint="imprint" :label="`Reading ${fileName}`">
                        <template #fallback>
                            <div class="flex min-h-64 flex-col py-2" role="status" aria-busy="true" :aria-label="`Reading ${fileName}`">
                                <span class="skeleton block h-5 w-72 max-w-full" />
                                <span class="mt-4 flex flex-col gap-2">
                                    <span class="skeleton block h-3 w-full" />
                                    <span class="skeleton block h-3 w-11/12" />
                                    <span class="skeleton block h-3 w-2/3" />
                                </span>
                                <span class="skeleton mt-6 block h-4 w-44" />
                                <span class="mt-3 flex flex-col gap-2">
                                    <span class="skeleton block h-3 w-80 max-w-full" />
                                    <span class="skeleton block h-3 w-64 max-w-full" />
                                </span>
                            </div>
                        </template>
                        <MarkdownDocument
                            v-model="draft"
                            editable
                            save="auto"
                            :stored="written"
                            :saving="saving"
                            :caret-at="caretAt"
                            :label="story.path"
                            :placeholder="HINT"
                            class="min-h-64"
                            @save="commit"
                        >
                            <template #note>
                                <template v-if="authored === 0">
                                    With no <code>## Acceptance criteria</code>, the agent reads checkable claims out of your prose instead, which
                                    works, but then the report grades itself against its own reading rather than against what you promised.
                                </template>
                                <template v-else>One verdict per criterion, in the order you wrote them. Enter opens the next one.</template>
                            </template>
                        </MarkdownDocument>
                    </Await>

                    <Notice v-if="failure" :of="noticeOf(failure)" class="mt-4" />
                </div>

                <!-- Report actions stay inside the measured column. -->
                <div class="mt-4 flex items-center justify-end gap-2 border-t border-line/60 pt-4">
                    <!-- Narrows the run to this story; not a second way to start one, the run pill still owns the gate and the label. -->
                    <Button label="Run only this" size="small" severity="secondary" @click="emit(`run`)">
                        <template #icon><Icon name="play" /></template>
                    </Button>
                    <!-- Delete asks once, in place; the ask costs less than a git restore for a stray click. -->
                    <Button v-if="!confirmRemove" size="small" severity="danger" label="Delete" @click="confirmRemove = true" />
                    <Button v-else size="small" severity="danger" :label="`Delete ${story.path.split(`/`).pop()}?`" @click="discard" />
                </div>
            </div>
        </template>
    </DisclosureRow>
</template>
