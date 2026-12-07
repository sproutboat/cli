import { afterEach, expect, test } from "bun:test";
import { fetchMulti, MultiFetchError, type ResolvedAddress } from "./multi-fetch";

const NAME = "https://api.example.com";

function resolver(...addresses: string[]) {
  return async (): Promise<ResolvedAddress[]> =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
}

function recorder(answer: (n: number) => Response | Promise<Response>) {
  const calls: { url: string; init: BunFetchRequestInit }[] = [];
  return {
    calls,
    transport: async (url: string, init: BunFetchRequestInit) => {
      calls.push({ url, init });
      return answer(calls.length - 1);
    },
  };
}

const ok = () => new Response("ok");
const edgeRefused = () => new Response("busy", { status: 503, headers: { "sb-edge-refused": "no-leader" } });

test("a refused connect moves to the next address, with the name kept for Host and TLS", async () => {
  const { calls, transport } = recorder((n) => {
    if (n === 0) throw new Error("ECONNREFUSED");
    return ok();
  });
  const response = await fetchMulti(
    `${NAME}/v1/apps?after=1`,
    {},
    { lookup: resolver("192.0.2.1", "192.0.2.2"), transport },
  );
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe("https://192.0.2.1:443/v1/apps?after=1");
  expect(calls[1]!.url).toBe("https://192.0.2.2:443/v1/apps?after=1");
  for (const call of calls) {
    expect(new Headers(call.init.headers).get("host")).toBe("api.example.com");
    expect(call.init.tls?.serverName).toBe("api.example.com");
  }
});

test("a TLS handshake failure and a reset both move on", async () => {
  const { calls, transport } = recorder((n) => {
    if (n === 0) throw new Error("tls handshake failed");
    if (n === 1) throw new Error("ECONNRESET");
    return ok();
  });
  await fetchMulti(NAME, {}, { lookup: resolver("192.0.2.1", "192.0.2.2", "192.0.2.3"), transport });
  expect(calls.map((call) => call.url)).toEqual([
    "https://192.0.2.1:443/",
    "https://192.0.2.2:443/",
    "https://192.0.2.3:443/",
  ]);
});

test("a connect that never answers is abandoned after the connect timeout", async () => {
  const transport = (_url: string, init: BunFetchRequestInit) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const started = performance.now();
  let failure: unknown;
  try {
    await fetchMulti(NAME, {}, { lookup: resolver("192.0.2.1", "192.0.2.2"), transport, connectTimeoutMs: 20 });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(MultiFetchError);
  expect(failure).toMatchObject({ attempts: 2 });
  expect(performance.now() - started).toBeLessThan(1000);
});

test("the edge's own 503 is retried for a POST, body and all", async () => {
  const { calls, transport } = recorder((n) => (n === 0 ? edgeRefused() : ok()));
  const response = await fetchMulti(
    NAME,
    { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' },
    { lookup: resolver("192.0.2.1", "192.0.2.2"), transport },
  );
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(2);
  expect(calls.map((call) => call.init.body)).toEqual(['{"a":1}', '{"a":1}']);
});

test("a body of bytes is replayable too", async () => {
  const bodies: unknown[] = [];
  const { transport } = recorder((n) => (n === 0 ? edgeRefused() : ok()));
  const body = new Uint8Array([1, 2, 3]);
  await fetchMulti(
    NAME,
    { method: "PUT", body },
    {
      lookup: resolver("192.0.2.1", "192.0.2.2"),
      transport: async (url, init) => {
        bodies.push(init.body);
        return transport(url, init);
      },
    },
  );
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(body);
  expect(bodies[1]).toBe(body);
});

test("a bare 502, 503 or 504 is retried for GET and HEAD", async () => {
  for (const status of [502, 503, 504]) {
    const { calls, transport } = recorder((n) => (n === 0 ? new Response("", { status }) : ok()));
    const response = await fetchMulti(
      NAME,
      { method: "HEAD" },
      { lookup: resolver("192.0.2.1", "192.0.2.2"), transport },
    );
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
  }
});

test("a bare 5xx is not retried for a POST, and no other status is retried at all", async () => {
  const cases: { method: string; status: number }[] = [
    { method: "POST", status: 503 },
    { method: "POST", status: 500 },
    { method: "GET", status: 500 },
    { method: "GET", status: 409 },
  ];
  for (const one of cases) {
    const { calls, transport } = recorder(() => new Response("", { status: one.status }));
    const response = await fetchMulti(NAME, one.method === "GET" ? {} : { method: one.method }, {
      lookup: resolver("192.0.2.1", "192.0.2.2"),
      transport,
    });
    expect(response.status).toBe(one.status);
    expect(calls).toHaveLength(1);
  }
});

test("every address is tried once, in order, and the first answer that is not retryable stops it", async () => {
  const refusedThree = recorder(() => edgeRefused());
  const last = await fetchMulti(
    NAME,
    { method: "PUT" },
    { lookup: resolver("192.0.2.1", "192.0.2.2", "192.0.2.3"), transport: refusedThree.transport },
  );
  expect(last.status).toBe(503);
  expect(await last.text()).toBe("busy");
  expect(refusedThree.calls).toHaveLength(3);

  const stops = recorder((n) => (n === 1 ? new Response("", { status: 404 }) : edgeRefused()));
  const response = await fetchMulti(
    NAME,
    { method: "PUT" },
    { lookup: resolver("192.0.2.1", "192.0.2.2", "192.0.2.3"), transport: stops.transport },
  );
  expect(response.status).toBe(404);
  expect(stops.calls).toHaveLength(2);
});

test("a repeated address is tried once", async () => {
  const { calls, transport } = recorder((n) => (n === 0 ? edgeRefused() : ok()));
  await fetchMulti(NAME, {}, { lookup: resolver("192.0.2.1", "192.0.2.1", "192.0.2.2"), transport });
  expect(calls.map((call) => call.url)).toEqual(["https://192.0.2.1:443/", "https://192.0.2.2:443/"]);
});

test("the total time cap 60 s stops the walk even when addresses remain", async () => {
  let clock = 0;
  const transport = () => {
    clock += 31_000;
    throw new Error("ECONNREFUSED");
  };
  const failure = fetchMulti(
    NAME,
    {},
    { lookup: resolver("192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"), transport, now: () => clock },
  );
  await expect(failure).rejects.toMatchObject({ attempts: 2 });
});

test("a stream body is sent once, to the name, and never retried", async () => {
  const { calls, transport } = recorder(() => edgeRefused());
  const body = new ReadableStream({ start: (controller) => controller.close() });
  const response = await fetchMulti(
    NAME,
    { method: "POST", body },
    { lookup: resolver("192.0.2.1", "192.0.2.2"), transport },
  );
  expect(response.status).toBe(503);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(`${NAME}/`);
  expect(calls[0]!.init.tls).toBeUndefined();
});

test("a URL that is already an address is not resolved or pinned", async () => {
  const { calls, transport } = recorder(() => ok());
  await fetchMulti(
    "http://192.0.2.5:8080/v1/config",
    {},
    {
      lookup: async () => {
        throw new Error("the resolver must not be called");
      },
      transport,
    },
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("http://192.0.2.5:8080/v1/config");
  expect(calls[0]!.init.tls).toBeUndefined();
});

test("a caller's abort stops the walk instead of trying another address", async () => {
  const controller = new AbortController();
  controller.abort();
  const { calls, transport } = recorder(() => ok());
  await expect(
    fetchMulti(NAME, { signal: controller.signal }, { lookup: resolver("192.0.2.1", "192.0.2.2"), transport }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(0);
});

test("a caller's abort still reaches the response body after the headers arrive", async () => {
  const controller = new AbortController();
  const transport = (_url: string, init: BunFetchRequestInit) =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(stream) {
            init.signal?.addEventListener("abort", () => stream.error(new Error("aborted")));
          },
        }),
      ),
    );
  const response = await fetchMulti(NAME, { signal: controller.signal }, { lookup: resolver("192.0.2.1"), transport });
  controller.abort();
  await expect(response.text()).rejects.toThrow("aborted");
});

test("the caller's headers survive and the Host header is the name", async () => {
  const { calls, transport } = recorder(() => ok());
  await fetchMulti(
    NAME,
    { headers: { authorization: "Bearer test", "x-keep": "1" } },
    {
      lookup: resolver("192.0.2.1"),
      transport,
    },
  );
  const headers = new Headers(calls[0]!.init.headers);
  expect(headers.get("authorization")).toBe("Bearer test");
  expect(headers.get("x-keep")).toBe("1");
  expect(headers.get("host")).toBe("api.example.com");
});

const onLinux = process.platform === "linux" ? test : test.skip;
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(hostname: string, fetch: (request: Request) => Response | Promise<Response>, port = 0) {
  const server = Bun.serve({ hostname, port, fetch });
  servers.push(server);
  return server;
}

onLinux("a real refused address is skipped and the real one answers, Host included", async () => {
  const seen: string[] = [];
  const alive = serve("127.0.0.2", (request) => {
    seen.push(request.headers.get("host") ?? "");
    return new Response("ok");
  });
  const response = await fetchMulti(
    `http://cloud.example.test:${alive.port}/v1/config`,
    {},
    { lookup: resolver("127.0.0.1", "127.0.0.2") },
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("ok");
  expect(seen).toEqual([`cloud.example.test:${alive.port}`]);
});

onLinux("a real edge-refused POST runs nothing and the second box answers", async () => {
  const bodies: string[] = [];
  const first = serve("127.0.0.2", async (request) => {
    bodies.push(await request.text());
    return new Response("busy", { status: 503, headers: { "sb-edge-refused": "no-leader" } });
  });
  const second = serve(
    "127.0.0.3",
    async (request) => {
      bodies.push(await request.text());
      return new Response("ok");
    },
    first.port,
  );
  const response = await fetchMulti(
    `http://cloud.example.test:${first.port}/v1/apps`,
    { method: "POST", body: '{"host":"blog.example.com"}' },
    { lookup: resolver("127.0.0.2", "127.0.0.3") },
  );
  expect(response.status).toBe(200);
  expect(second.port).toBe(first.port);
  expect(bodies).toEqual(['{"host":"blog.example.com"}', '{"host":"blog.example.com"}']);
});
