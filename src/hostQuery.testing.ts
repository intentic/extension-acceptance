import { type IntenticApi, type SandboxQuerySpec, useLoaded } from "@intentic/extension-api";
import { useQuery } from "@tanstack/vue-query";
import { computed, toValue } from "vue";

// `api.sandbox.query` for the fake hosts of these tests, on the test's own query client: a real read, so what a test waits
// for is the same `loaded` the views draw from. Always reachable, since no test here is about a sandbox that is not.
const query = <T, Selected = T>(spec: SandboxQuerySpec<T, Selected>) => {
    const wanted = computed(() => spec.enabled === undefined || toValue(spec.enabled));
    const read = useQuery<T, Error, Selected>({
        queryKey: spec.queryKey,
        queryFn: spec.queryFn,
        enabled: wanted,
        ...(spec.select === undefined ? {} : { select: spec.select }),
    });
    const error = computed(() => read.error.value?.message);
    const loaded = useLoaded<Selected>(() => ({
        data: read.data.value,
        error: error.value,
        fetching: read.isFetching.value,
        wanted: wanted.value,
        retry: () => void read.refetch(),
    }));
    return { query: read, error, loaded };
};

// SAFETY: the parts of the host's own result these composables read are all here; the overloads are not worth restating.
export const hostQuery = query as unknown as IntenticApi["sandbox"]["query"];
