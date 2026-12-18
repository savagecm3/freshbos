import { describe, expect, it } from "vite-plus/test";
import { resolveMemberPermissions } from "../server/services/auth-service";
import type { RoleName } from "../server/services/auth-service";
import { checkApiEndpointPermission } from "./api-permissions";

const allowed = (role: RoleName, method: string, path: string) =>
  checkApiEndpointPermission(method, path, { ...resolveMemberPermissions(role, undefined), role })
    .allowed;

describe("reminder and late-fee defaults for the invoice editor", () => {
  it("are readable by every role that creates invoices", () => {
    for (const role of ["owner", "admin", "manager"] as const)
      expect(allowed(role, "GET", "/api/settings/reminders"), role).toBe(true);
  });

  it("stay closed to roles that don't create invoices, and to other settings", () => {
    for (const role of ["employee", "contractor"] as const)
      expect(allowed(role, "GET", "/api/settings/reminders"), role).toBe(false);
    expect(allowed("manager", "GET", "/api/settings/emails")).toBe(false);
    expect(allowed("manager", "GET", "/api/settings/payments")).toBe(false);
  });

  it("can only be changed in Settings", () => {
    expect(allowed("manager", "PUT", "/api/settings/reminders")).toBe(false);
    expect(allowed("admin", "PUT", "/api/settings/reminders")).toBe(true);
  });
});
