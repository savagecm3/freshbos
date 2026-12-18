/**
 * .cloudflare/types/index.d.ts (from `cf workers types`) adds the Workers runtime globals to the same
 * program as the browser code (DOM lib). Its `Body.json<T>()` makes `await res.json()` `unknown`,
 * where the DOM lib (and the browser code written against it) has `any`. Restore the DOM signature.
 */
interface Response {
  json(): Promise<any>;
}
