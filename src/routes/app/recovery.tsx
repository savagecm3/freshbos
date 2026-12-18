import { createFileRoute } from "@tanstack/react-router";
import { RecoveryPage } from "../../client/pages/recovery";

// Public (no session: nothing else works in recovery mode). The API checks SETUP_TOKEN.
export const Route = createFileRoute("/recovery")({ component: RecoveryPage });
