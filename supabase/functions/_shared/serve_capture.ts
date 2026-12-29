// Test support. The deployed index.ts files call Deno.serve(handler) when they load. Import this
// module FIRST in a spec, then the index.ts files: each handler is kept here under its function
// name, so a test can call exactly what the platform would call. No network port is opened.
// deno-lint-ignore-file no-explicit-any
export type Served = (req: Request) => Promise<Response> | Response;
export const served = new Map<string, Served>();

const realServe = Deno.serve;
(Deno as any).serve = (...args: any[]) => {
  const handler = args.find((a) => typeof a === "function") as Served | undefined;
  const slug = /\/functions\/([^/]+)\/index\.ts/.exec((new Error().stack ?? "").replaceAll("\\", "/"))?.[1];
  if (!handler || !slug) throw new Error("serve_capture: could not tell which function called Deno.serve");
  served.set(slug, handler);
  return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
};

/** Put the real Deno.serve back once every index.ts has loaded. */
export function releaseServe(): void {
  (Deno as any).serve = realServe;
}
