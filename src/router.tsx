import { createRouter } from "@tanstack/react-router";
import { NotFoundScreen, RouteErrorScreen } from "./client/components/route-status";
import { routeTree } from "./routeTree.gen";

/** Router factory used by TanStack Start on the server and in the browser. */
export function getRouter() {
  return createRouter({
    routeTree,
    defaultErrorComponent: RouteErrorScreen,
    defaultNotFoundComponent: NotFoundScreen,
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
  interface StaticDataRouteOption {
    /** Permission module (session.permissions.modules key) required to open the route. */
    module?: string;
  }
}
