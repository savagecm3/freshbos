// What the signed-in member's role may request, using the same table the server enforces
// (src/shared/api-permissions.ts). Pages use it to skip requests that would only come back 403
// (and show a red "no access" toast) for roles that can't read that data.
import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import type { CapabilityKey, ModuleKey } from "../../shared/roles";
import { SESSION_QUERY_KEY } from "./session";
import type { SessionPermissions, SessionState } from "./session";

/** True when `perms` may call `method path`. Unknown permissions (no session yet) let the server decide. */
export function canRequest(
  perms: SessionPermissions | null | undefined,
  method: string,
  path: string,
): boolean {
  if (!perms?.role) return true;
  let pathname = path.split("?")[0] ?? path;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // keep the raw path
  }
  return checkApiEndpointPermission(method.toUpperCase(), pathname, {
    role: perms.role,
    level: perms.level ?? 0,
    modules: perms.modules as Record<ModuleKey, boolean>,
    capabilities: perms.capabilities as Record<CapabilityKey, boolean>,
  }).allowed;
}

/** The cached session's permissions, or null before the session has loaded. */
export function sessionPermissions(qc: QueryClient): SessionPermissions | null {
  return qc.getQueryData<SessionState>(SESSION_QUERY_KEY)?.permissions ?? null;
}

/** `can(method, path)` for the signed-in member. */
export function useCanRequest(): (method: string, path: string) => boolean {
  const qc = useQueryClient();
  const perms = sessionPermissions(qc);
  return (method, path) => canRequest(perms, method, path);
}

/** Shorthand for reads: `useCanRead()("/api/resources/projects")`. */
export function useCanRead(): (path: string) => boolean {
  const can = useCanRequest();
  return (path) => can("GET", path);
}
