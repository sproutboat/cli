/**
 * What each example (and dogfood app) is expected to do, as HTTP requests: `smoke.ts` drives a standalone binary and
 * `workerd.ts` the same example, unchanged, under workerd. One that only works on Sproutboat fails the second run, which is
 * the point. Deliberate differences are in `WORKERD_PARTIAL_SKIPS` and `WORKERD_SKIPS`, each with its reason.
 */
import type { JsonValue } from "../src/json";
import { projectDir } from "../test/fixtures/lib/projects";

export type Runtime = "standalone" | "workerd";
export type Ok = (name: string, cond: boolean, detail?: JsonValue) => void;
export type Context = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  text: (url: string, init?: RequestInit) => Promise<string>;
  runtime: Runtime;
};
export type Check = (base: string, ok: Ok, context: Context) => Promise<void>;

/** A starter is checked by its own tests run against the server this runner started: Bun runs the same `node:test` files
 * `npm test` runs, with BASE_URL pointing at the binary or workerd, so they are proven on all three runtimes. */
const ownTests =
  (name: string): Check =>
  async (base, ok) => {
    const child = Bun.spawn([process.execPath, "test", "test/"], {
      cwd: projectDir(name),
      env: { ...process.env, BASE_URL: base, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 240_000,
      killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    ok("its own tests pass against this server", code === 0, code === 0 ? undefined : (out + err).trim().slice(-3000));
  };

export const CHECKS = {
  hello: async (base, ok, { text }) => {
    ok("greets the world", (await text(base + "/")) === "Hello, red-proof!\n");
    ok("reads the query string", (await text(base + "/?name=sprout")) === "Hello, sprout!\n");
  },

  "fixtures/cf-json": async (base, ok, { fetch }) => {
    const response = await fetch(base + "/");
    ok("returns a JSON content type", response.headers.get("content-type")?.includes("application/json") === true);
    ok("returns the JSON object", JSON.stringify(await response.json()) === '{"hello":"world"}');
  },

  "fixtures/cf-cookies": async (base, ok, { text }) => {
    ok(
      "reads a named cookie",
      (await text(base + "/", { headers: { cookie: "other=1; __uid=abc=123" } })) === "abc=123",
    );
    ok(
      "does not match a prefix",
      (await text(base + "/", { headers: { cookie: "__uid_extra=no" } })) === "No cookie with name: __uid",
    );
  },

  "fixtures/cf-redirects": async (base, ok, { fetch }) => {
    const redirect = await fetch(base + "/old-guide?from=search", { redirect: "manual" });
    ok("redirects a mapped path", redirect.status === 301 && redirect.headers.get("location") === base + "/guide", {
      status: redirect.status,
      location: redirect.headers.get("location"),
    });
    ok("does not redirect an unmapped path", (await fetch(base + "/unknown", { redirect: "manual" })).status === 404);
  },

  "fixtures/cf-headers": async (base, ok, { fetch }) => {
    const response = await fetch(base + "/");
    ok("returns the page", (await response.text()) === "Protected page");
    ok(
      "sets security headers",
      response.headers.get("x-content-type-options") === "nosniff" &&
        response.headers.get("x-frame-options") === "DENY" &&
        response.headers.get("content-security-policy") === "default-src 'none'",
    );
  },

  "fixtures/cf-post": async (base, ok, { fetch, text }) => {
    const json = await fetch(base + "/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"message":"hello"}',
    });
    ok(
      "reads JSON bodies",
      json.status === 200 && JSON.stringify(await json.json()) === '{"received":{"message":"hello"}}',
    );
    const invalid = await fetch(base + "/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    ok("rejects malformed JSON", invalid.status === 400);
    ok(
      "reads text bodies",
      (await text(base + "/", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" })) ===
        "hello",
    );
    ok(
      "rejects unsupported media",
      (
        await fetch(base + "/", {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: "a",
        })
      ).status === 415,
    );
  },

  kv: async (base, ok, { fetch, text }) => {
    await fetch(base + "/greeting", { method: "PUT", body: "hello" });
    ok("get returns what put stored", (await text(base + "/greeting")) === "hello\n");
    ok("list includes the key", (await text(base + "/")).includes("greeting"));
    ok("a missing key is a 404", (await fetch(base + "/nope")).status === 404);
    await fetch(base + "/greeting", { method: "DELETE" });
    ok("delete removes it", (await fetch(base + "/greeting")).status === 404);
  },

  d1: async (base, ok, { fetch }) => {
    const created = await (await fetch(base + "/", { method: "POST", body: '{"title":"read the docs"}' })).json();
    ok("insert returns a row id", Number(created.id) > 0, created);
    const rows = await (await fetch(base + "/")).json();
    ok(
      "select returns the row",
      rows.some((r: { title: string }) => r.title === "read the docs"),
      rows,
    );
  },

  r2: async (base, ok, { fetch, text }) => {
    await fetch(base + "/notes.txt", { method: "PUT", body: "the file contents" });
    const got = await fetch(base + "/notes.txt");
    ok("get returns the body", (await got.text()) === "the file contents");
    ok("get returns an etag", !!got.headers.get("etag"));
    ok("list includes the key", (await text(base + "/")).includes("notes.txt"));
  },

  queue: async (base, ok, { fetch, text }) => {
    const sent = await fetch(base + "/", { method: "POST", body: '{"email":"someone@example.com"}' });
    ok("send accepts without waiting", sent.status === 202);
    // The consumer runs out of band — poll rather than assume it already has.
    let delivered = false;
    for (let i = 0; i < 40 && !delivered; i++) {
      delivered = (await text(base + "/")).includes("someone@example.com");
      if (!delivered) await Bun.sleep(250);
    }
    ok("the consumer received the message", delivered);
  },

  cron: async (base, ok, { text }) => {
    // Only that the handler and binding work: waiting for a */1 tick would put
    // a minute into every run. The cron firing itself is covered by the
    // kitchen-sink conformance suite.
    ok("reports a tick count before any tick", (await text(base + "/")).startsWith("0 ticks"));
  },

  "durable-object": async (base, ok, { text }) => {
    ok("first call to a name is 1", (await text(base + "/downloads")) === "downloads: 1\n");
    ok("the same name keeps counting", (await text(base + "/downloads")) === "downloads: 2\n");
    ok("a different name is its own object", (await text(base + "/signups")) === "signups: 1\n");
  },

  assets: async (base, ok, { fetch }) => {
    const home = await fetch(base + "/");
    ok("serves index.html from public/", (await home.text()).includes("Served from public/"));
    ok("with an html content-type", (home.headers.get("content-type") || "").includes("text/html"));
    const api = await (await fetch(base + "/api/time")).json();
    ok("run_sprout_first gives /api to the handler", !Number.isNaN(Date.parse(String(api.now))), api);
  },

  analytics: async (base, ok, { fetch, runtime }) => {
    const sent = await fetch(base + "/", { method: "POST", body: '{"path":"/pricing"}' });
    ok("writeDataPoint accepts a point", sent.status === 202);
    if (runtime === "workerd") return; // query() is a Sproutboat extension: see WORKERD_PARTIAL_SKIPS
    const rows = await (await fetch(base + "/")).json();
    ok(
      "query returns the recorded point",
      rows.some((r: { blobs: string[] }) => r.blobs[0] === "/pricing"),
      rows,
    );
  },

  "fixtures/upload": async (base, ok, { fetch, runtime }) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode("first "));
        await Bun.sleep(400);
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        controller.close();
      },
    });
    const init: RequestInit & { duplex: string } = { method: "POST", body, duplex: "half" };
    const counted = await (await fetch(base + "/", init)).json();
    ok(
      "the handler reads the body as it arrives",
      // How far apart the chunks arrive is how this server paces a connection; workerd may coalesce them.
      counted.bytes === 6 + 8 * 1024 * 1024 && (runtime === "workerd" || counted.spreadMs > 200),
      counted,
    );
  },

  "fixtures/request": async (base, ok, { fetch }) => {
    const forwarded = await (
      await fetch(base + "/forward", { method: "POST", headers: { "x-from": "client" }, body: "hi é" })
    ).json();
    ok(
      "a copy of the incoming request keeps its method, headers and body",
      JSON.stringify(forwarded) ===
        JSON.stringify({
          url: "https://upstream.example/echo",
          method: "POST",
          from: "client",
          body: "hi é",
          incomingUsed: true,
        }),
      forwarded,
    );
    const rules = await (await fetch(base + "/rules")).json();
    ok(
      "init merges, clone() tees, a used body cannot be copied, GET refuses a body, incoming headers are immutable",
      JSON.stringify(rules) ===
        JSON.stringify({
          merged: ["PUT", [["x-b", "2"]], "abc", "abc"],
          originalUsed: true,
          copyUsed: "TypeError: Cannot reconstruct a Request with a used body.",
          getWithBody: "TypeError: Request with a GET or HEAD method cannot have a body.",
          immutable: "TypeError: Can't modify immutable headers.",
        }),
      rules,
    );
  },

  "outbound-fetch": async (base, ok, { fetch, text, runtime }) => {
    ok("fetches a public host", (await text(base + "/")).startsWith("example.com answered with 200"));
    if (runtime === "workerd") return; // the private-address refusal is Sproutboat policy: see WORKERD_PARTIAL_SKIPS
    ok("refuses a private address", (await fetch(base + "/blocked")).status === 403);
  },

  ratelimit: async (base, ok, { fetch }) => {
    let last = 200;
    for (let i = 0; i < 4; i++) last = (await fetch(base + "/limited")).status;
    ok("the 4th request over the limit is a 429", last === 429);
  },

  "vars-secrets": async (base, ok, { text }) => {
    ok(
      "reads the baked-in var and the injected secret",
      (await text(base + "/")) === "hej, your key ends in ...-key\n",
    );
  },

  waituntil: async (base, ok, { text }) => {
    ok("answers before the background write", (await text(base + "/")) === "ok\n");
    // The write runs after the response: poll rather than assume it already has.
    let stored = "";
    for (let i = 0; i < 40 && !/^\d+$/.test(stored); i++) {
      stored = await text(base + "/check");
      if (!/^\d+$/.test(stored)) await Bun.sleep(100);
    }
    ok("the background write landed", /^\d+$/.test(stored), stored);
  },

  // The dashboard's API, its page and its chat room. kitchen-sink has its own, much longer, harnesses on both backends
  // (dogfood/kitchen-sink/harness.ts); these requests are what holds it to the Workers style on workerd.
  "dogfood/kitchen-sink": async (base, ok, { fetch, text }) => {
    ok("the dashboard is the page", (await text(base + "/")).includes("<h1>Sproutboat Notes"));
    const health = await (await fetch(base + "/healthz")).json();
    ok("/healthz answers {ok: true}", health.ok === true, health);
    const info = await (await fetch(base + "/api/info")).json();
    ok(
      "/api/info says which bindings this build has",
      info.bindings?.kv === true &&
        info.bindings?.d1 === true &&
        info.bindings?.r2 === true &&
        info.bindings?.durable_object === true,
      info.bindings,
    );
    const first = await (await fetch(base + "/api/kv/incr", { method: "POST" })).json();
    const second = await (await fetch(base + "/api/kv/incr", { method: "POST" })).json();
    ok("the KV counter increments", second.n === first.n + 1, { first, second });
    const signed = await fetch(base + "/api/guestbook", {
      method: "POST",
      body: JSON.stringify({ name: "Ada", msg: "hello from the check" }),
    });
    const guestbook = await signed.json();
    ok("the guestbook takes a signature", signed.status === 201 && guestbook.rows?.[0]?.name === "Ada", guestbook);
    const stored = await fetch(
      base + "/api/r2/chunk?name=check.txt&id=00000000000000cc&n=0&count=1&total=5&type=text%2Fplain",
      {
        method: "PUT",
        body: "hello",
      },
    );
    ok("R2 takes a one-chunk file", stored.status === 201, stored.status);
    ok("R2 serves it back", (await text(base + "/api/r2/file?name=check.txt")) === "hello");
    await fetch(base + "/api/queue/enqueue", { method: "POST", body: JSON.stringify({ label: "check" }) });
    let processed = 0;
    for (let i = 0; i < 40 && processed === 0; i++) {
      processed = Number((await (await fetch(base + "/api/queue")).json()).counts?.processed || 0);
      if (processed === 0) await Bun.sleep(250);
    }
    ok("the queue consumer recorded the job", processed > 0, { processed });
    const peer = await (await fetch(base + "/api/quote")).json();
    ok("the quote tile reaches quote-service through the service binding", peer.ok === true, peer);
    ok(
      "a plain GET of the chat path says no upgrade was asked for (426)",
      (await fetch(base + "/api/chat?probe=1")).status === 426,
    );
    const frame = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(base.replace("http", "ws") + "/api/chat");
      const timer = setTimeout(() => reject(new Error("no history frame within 10 s")), 10_000);
      socket.onmessage = (event) => {
        clearTimeout(timer);
        socket.close();
        resolve(String(event.data));
      };
      socket.onerror = () => reject(new Error("the chat socket did not open"));
    });
    ok("the chat room answers a WebSocket with its history", JSON.parse(frame).type === "history", frame);
  },

  "dogfood/quote-service": async (base, ok, { fetch }) => {
    const quote = await (await fetch(base + "/random")).json();
    ok("/random is a quote", Boolean(quote.content) && Boolean(quote.author), quote);
    const index = await (await fetch(base + "/")).json();
    ok("/ says what the service is", index.service === "quote-service", index);
    ok("an unknown path is a 404", (await fetch(base + "/nope")).status === 404);
  },

  "templates/realtime-room": ownTests("templates/realtime-room"),
  "templates/api-d1": ownTests("templates/api-d1"),
  "templates/site-api": ownTests("templates/site-api"),
  "templates/jobs": ownTests("templates/jobs"),

  "service-bindings/callee": async (base, ok, { text }) => {
    ok("greets by name", (await text(base + "/?name=sprout")) === "hello, sprout, from the callee\n");
  },

  // The caller reaches the callee through a service binding, so this one needs an edge (workerd runs both).
  "service-bindings/caller": async (base, ok, { text }) => {
    ok(
      "the callee answers through the binding",
      (await text(base + "/?name=sprout")) === "hello, sprout, from the callee\n",
    );
    ok("the default name", (await text(base + "/")) === "hello, there, from the callee\n");
  },
} satisfies Record<string, Check>;

export const STANDALONE_SKIPS = new Map([
  [
    "dogfood/kitchen-sink",
    "it has its own harnesses (dogfood/kitchen-sink/harness-standalone.ts) and a service binding a standalone binary cannot have",
  ],
  ["service-bindings/caller", "a standalone binary has no edge to route a service binding through"],
]);

/** Secret values for the examples that declare any: workerd reads them from .dev.vars, a binary from its environment. */
export const SECRETS = new Map([
  ["vars-secrets", { API_KEY: "demo-key" }],
  ["dogfood/kitchen-sink", { ADMIN_TOKEN: "s3cr3t-admin" }],
]);

/** Examples workerd does not run, with why. Empty means every public example runs there. */
export const WORKERD_SKIPS = new Map<string, string>();

/** Examples whose requests are only partly sent to workerd, where Sproutboat does something on purpose that Workers does not. */
export const WORKERD_PARTIAL_SKIPS = new Map([
  [
    "analytics",
    "query() reads data points back, which is a Sproutboat extension: Workers' Analytics Engine is write-only",
  ],
  [
    "outbound-fetch",
    "refusing a private address (169.254.169.254) is Sproutboat's egress policy; workerd would try to connect",
  ],
  [
    "fixtures/upload",
    "the 200 ms spread between the first and last chunk is how this runtime paces a connection; workerd may coalesce them",
  ],
]);

/** Examples checked against Cloudflare's own runtime types; an entry says why the example cannot pass. */
export const CLOUDFLARE_TYPES_SKIPS = new Map([
  [
    "dogfood/kitchen-sink",
    "its entry is JavaScript (see its README), so there is nothing to typecheck; workerd still runs it",
  ],
  ["analytics", "env.EVENTS.query() is a Sproutboat extension and is not in Cloudflare's AnalyticsEngineDataset"],
]);
