import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * Password-reset and team-invite emails link to /reset-password?token=...(&invite=1). The sign-in
 * screen handles the token (?reset=...), so hand it over with a full page load: the login screen
 * reads the token once, when it first renders.
 */
export const Route = createFileRoute("/reset-password")({
  beforeLoad: ({ location }) => {
    const token = new URLSearchParams(location.searchStr).get("token") ?? "";
    throw redirect({
      href: token ? `/login?reset=${encodeURIComponent(token)}` : "/login",
      reloadDocument: true,
    });
  },
  component: () => null,
});
