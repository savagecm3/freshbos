import { QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, errorMessage } from "../lib/api";
import { canRequest, sessionPermissions } from "../lib/can";
import { notify } from "../lib/notify";

let lastError = { msg: "", at: 0 };

/**
 * Surface failed queries instead of leaving pages silently empty.
 * - 401s are handled by the session hook (it shows the login screen), so they're not toasted.
 * - A query can opt out with `meta: { silentError: true }` when the page shows its own error UI.
 * - A 403 for data the member's role can't read anyway (see lib/can.ts) is expected, not an error:
 *   the page shows what the role can see. Requests the role should be able to make still toast.
 * - Identical messages within a few seconds are collapsed so one outage doesn't stack ten toasts.
 */
export const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.meta?.silentError) return;
      if (error instanceof ApiError && error.status === 401) return;
      if (error instanceof ApiError && error.status === 403 && error.path) {
        if (!canRequest(sessionPermissions(queryClient), "GET", error.path)) return;
      }
      const msg = errorMessage(error, "Couldn't load data from the server.");
      const now = Date.now();
      if (msg === lastError.msg && now - lastError.at < 5000) return;
      lastError = { msg, at: now };
      notify(msg, "error");
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        // Don't retry auth/permission/not-found errors; they won't change on retry.
        if (error instanceof ApiError && [400, 401, 403, 404, 409, 422].includes(error.status))
          return false;
        return failureCount < 2;
      },
    },
  },
});
