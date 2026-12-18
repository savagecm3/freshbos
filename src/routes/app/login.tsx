import { createFileRoute } from "@tanstack/react-router";

// /login renders nothing itself: AppShell shows the login screen when signed out and redirects to / when signed in.
function LoginRoute() {
  return null;
}

export const Route = createFileRoute("/login")({ component: LoginRoute });
