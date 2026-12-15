import { describe, expect, test } from "bun:test";
import { formatFailure } from "./failure";
import { cloudUnavailable, routeStorage, StorageUsageError, type Resource, type KvContents } from "./storage-cli";

const resource = (product: "kv" | "d1" | "r2" | "queues", args: string[]): Resource => {
  const route = routeStorage(product, args);
  if (route.kind !== "resource") throw new Error(`not a resource route: ${args.join(" ")}`);
  return route;
};
const contents = (args: string[]): KvContents => {
  const route = routeStorage("kv", args);
  if (route.kind !== "kv-contents") throw new Error(`not a contents route: ${args.join(" ")}`);
  return route;
};
const refused = (product: "kv" | "d1" | "r2" | "queues", args: string[]): string => {
  try {
    routeStorage(product, args);
  } catch (error) {
    if (error instanceof StorageUsageError) return error.message;
    throw error;
  }
  throw new Error(`accepted: ${product} ${args.join(" ")}`);
};

describe("resource verbs: Wrangler's spellings and the hidden aliases mean the same", () => {
  const pairs: ["kv" | "d1" | "r2" | "queues", string[], string[]][] = [
    ["kv", ["namespace", "create", "cache"], ["create", "cache"]],
    ["kv", ["namespace", "list"], ["list"]],
    ["kv", ["namespace", "delete", "cache"], ["delete", "cache"]],
    ["kv", ["namespace", "rename", "cache", "--new-name", "store"], ["rename", "cache", "store"]],
    ["r2", ["bucket", "create", "files"], ["create", "files"]],
    ["r2", ["bucket", "list"], ["list"]],
    ["r2", ["bucket", "info", "files"], ["info", "files"]],
    ["r2", ["bucket", "delete", "files"], ["delete", "files"]],
    ["d1", ["create", "db"], ["create", "db"]],
    ["d1", ["info", "db", "--json"], ["info", "db", "--json"]],
    ["queues", ["delete", "jobs"], ["delete", "jobs"]],
  ];
  for (const [product, primary, alias] of pairs)
    test(`${product} ${primary.join(" ")} = ${product} ${alias.join(" ")}`, () => {
      const left = resource(product, primary);
      const right = resource(product, alias);
      expect({ ...left, alias: false }).toEqual({ ...right, alias: false });
    });

  test("which spelling was typed is recorded, and a bare product lists", () => {
    expect(resource("kv", ["namespace", "list"]).alias).toBe(false);
    expect(resource("kv", ["list"]).alias).toBe(true);
    expect(resource("r2", ["create", "b"]).alias).toBe(true);
    expect(resource("d1", ["create", "db"]).alias).toBe(false);
    expect(resource("d1", ["rename", "a", "b"]).alias).toBe(true);
    expect(resource("kv", []).verb).toBe("list");
    expect(resource("r2", []).verb).toBe("list");
    expect(resource("queues", []).verb).toBe("list");
  });

  test("kv namespace delete and rename take an id or a binding instead of a name", () => {
    expect(resource("kv", ["namespace", "delete", "--namespace-id", "kv_1"]).selector).toEqual({
      by: "id",
      id: "kv_1",
    });
    expect(resource("kv", ["namespace", "delete", "--binding", "CACHE"]).selector).toEqual({
      by: "binding",
      binding: "CACHE",
    });
    const rename = resource("kv", ["namespace", "rename", "--namespace-id", "kv_1", "--new-name", "store"]);
    expect(rename).toMatchObject({ selector: { by: "id", id: "kv_1" }, newName: "store" });
    expect(refused("kv", ["namespace", "delete", "cache", "--namespace-id", "kv_1"])).toContain("once");
    expect(refused("kv", ["namespace", "delete", "--binding", "A", "--namespace-id", "kv_1"])).toContain("not both");
  });

  test("the delete confirmation flags are accepted, and the extras stay hidden but work", () => {
    expect(resource("kv", ["namespace", "delete", "cache", "-y"]).name).toBe("cache");
    expect(resource("d1", ["delete", "db", "--skip-confirmation"]).name).toBe("db");
    expect(resource("r2", ["bucket", "rename", "a", "b"])).toMatchObject({ verb: "rename", newName: "b" });
    expect(resource("kv", ["namespace", "info", "cache"]).verb).toBe("info");
  });

  test("a missing name or word is a usage error that says which", () => {
    expect(refused("kv", ["namespace"])).toContain("missing subcommand");
    expect(refused("kv", ["namespace", "frobnicate"])).toContain('unknown subcommand "frobnicate"');
    expect(refused("r2", ["bucket", "create"])).toContain("missing <name>");
    expect(refused("kv", ["namespace", "rename", "cache"])).toContain("missing <new-name>");
    expect(refused("d1", ["frobnicate"])).toContain('unknown subcommand "frobnicate"');
    expect(refused("queues", ["create", "a", "b"])).toContain('unexpected argument "b"');
    expect(refused("kv", ["namespace", "list", "extra"])).toContain('unexpected argument "extra"');
  });

  test("Wrangler flags that Sproutboat does not honour are refused with a reason", () => {
    expect(refused("kv", ["namespace", "create", "c", "--preview"])).toContain("no preview namespaces");
    expect(refused("kv", ["namespace", "create", "c", "--update-config"])).toContain("deploy");
    expect(refused("r2", ["bucket", "create", "b", "--jurisdiction", "eu"])).toContain("places storage itself");
    expect(refused("r2", ["bucket", "create", "b", "-s", "InfrequentAccess"])).toContain("places storage itself");
    expect(refused("d1", ["create", "db", "--location=weur"])).toContain("places storage itself");
    expect(refused("queues", ["create", "q", "--delivery-delay-secs", "3"])).toContain("config");
    expect(refused("queues", ["list", "--page", "2"])).toContain("not paged");
  });
});

describe("kv key, bulk and export: Wrangler's selectors and the namespace-first spelling", () => {
  test("--binding and --namespace-id mean Wrangler's shape: the key comes first", () => {
    const put = contents(["key", "put", "k", "v", "--binding", "CACHE"]);
    expect(put).toMatchObject({ area: "key", verb: "put", selector: { by: "binding", binding: "CACHE" } });
    expect(put.args).toEqual(["put", "k", "v"]);
    const get = contents(["key", "get", "--namespace-id", "kv_1", "k", "--text"]);
    expect(get.selector).toEqual({ by: "id", id: "kv_1" });
    expect(get.args).toEqual(["get", "k", "--text"]);
    expect(contents(["key", "list", "--binding", "CACHE", "--prefix", "a:"]).args).toEqual(["list", "--prefix", "a:"]);
  });

  test("without either flag the first positional is the namespace, as before", () => {
    const put = contents(["key", "put", "registrations", "k", "v"]);
    expect(put.selector).toEqual({ by: "name", name: "registrations" });
    expect(put.args).toEqual(["put", "k", "v"]);
    expect(contents(["key", "list", "registrations", "--prefix", "email:"]).args).toEqual([
      "list",
      "--prefix",
      "email:",
    ]);
    expect(contents(["bulk", "put", "registrations", "rows.json"]).args).toEqual(["put", "rows.json"]);
    expect(contents(["export", "registrations", "--output", "dump.json"])).toMatchObject({
      area: "export",
      selector: { by: "name", name: "registrations" },
    });
  });

  test("bulk takes the file, and Wrangler's -f, -y and --skip-confirmation confirm a delete", () => {
    expect(contents(["bulk", "get", "keys.json", "--binding", "CACHE"]).args).toEqual(["get", "keys.json"]);
    for (const flag of ["-f", "-y", "--skip-confirmation"])
      expect(contents(["bulk", "delete", "keys.json", "--binding", "CACHE", flag]).args).toEqual([
        "delete",
        "keys.json",
        "--yes",
      ]);
  });

  test("a flag value that looks like a positional is not one", () => {
    const put = contents(["key", "put", "ns", "k", "--path", "out.txt"]);
    expect(put.selector).toEqual({ by: "name", name: "ns" });
    expect(put.args).toEqual(["put", "k", "--path", "out.txt"]);
  });

  test("the flags of each command are Wrangler's; any other is an Unknown argument with exit 1", () => {
    expect(refused("kv", ["key", "list", "--binding", "C", "--limit", "1"])).toBe("Unknown argument: limit");
    expect(refused("kv", ["key", "list", "--binding", "C", "--limit", "1", "--cursor", "x"])).toBe(
      "Unknown arguments: limit, cursor",
    );
    expect(refused("kv", ["key", "get", "k", "--binding", "C", "--output", "o"])).toBe("Unknown argument: output");
    expect(refused("kv", ["key", "delete", "k", "--binding", "C", "-y"])).toBe("Unknown argument: y");
    expect(refused("kv", ["key", "get", "k", "--binding", "C", "--bogus-flag"])).toBe(
      "Unknown arguments: bogus-flag, bogusFlag",
    );
    expect(() => routeStorage("kv", ["key", "get", "--binding", "C"])).toThrow(
      expect.objectContaining({ exitCode: 1 }),
    );
  });

  test("a flag Sproutboat does not honour is refused with its reason, and exit 1 like any bad argument", () => {
    expect(() => routeStorage("kv", ["key", "put", "k", "v", "--binding", "C", "--preview"])).toThrow(
      expect.objectContaining({ exitCode: 1, message: expect.stringContaining("no preview namespaces") }),
    );
    expect(() => routeStorage("kv", ["key", "get", "k", "--binding", "C", "--jurisdiction", "eu"])).toThrow(
      expect.objectContaining({ exitCode: 1 }),
    );
    // The resource verbs keep their exit 2.
    expect(() => routeStorage("kv", ["namespace", "create", "c", "--preview"])).toThrow(
      expect.objectContaining({ exitCode: 2 }),
    );
  });

  test("key put takes a value or --path, and --ttl, --expiration and --metadata", () => {
    const put = contents(["key", "put", "k", "v", "--binding", "C", "--ttl", "60", "--metadata", '{"a":1}']);
    expect(put.args).toEqual(["put", "k", "v", "--ttl", "60", "--metadata", '{"a":1}']);
    expect(refused("kv", ["key", "put", "k", "--binding", "C"])).toBe(
      "Missing required option: exactly one of <value> and --path must be provided",
    );
    expect(refused("kv", ["key", "put", "k", "v", "--path", "f", "--binding", "C"])).toBe(
      "Conflicting options: <value> and --path cannot be used together. Please provide only one.",
    );
  });

  test("--remote is accepted; the Wrangler flags that are not supported say why", () => {
    expect(contents(["key", "get", "k", "--binding", "C", "--remote"]).args).toEqual(["get", "k"]);
    expect(contents(["key", "get", "k", "--binding", "C", "--local"]).remote).toBe(false);
    expect(refused("kv", ["key", "get", "k", "--binding", "C", "--local", "--remote"])).toContain("mutually exclusive");
    expect(refused("kv", ["export", "ns", "--output", "o.json", "--local"])).toContain("deployed resource");
    expect(refused("kv", ["bulk", "put", "f.json", "--binding", "C", "--preview"])).toContain("preview");
    expect(contents(["key", "get", "k", "--binding", "C", "--persist-to", "x"])).toMatchObject({ persistTo: "x" });
    expect(refused("kv", ["key", "get", "k", "--binding", "C", "--remote", "--persist-to", "x"])).toContain(
      "--persist-to is for local storage",
    );
    expect(refused("kv", ["namespace", "list", "--persist-to", "x"])).toContain("no local store");
  });

  test("a missing namespace, key, file or operation is a usage error", () => {
    expect(refused("kv", ["key", "get"])).toContain("exactly one of --binding and --namespace-id");
    expect(refused("kv", ["key", "get", "--binding", "C"])).toContain("Not enough non-option arguments");
    expect(refused("kv", ["bulk", "put", "--binding", "C"])).toContain("Not enough non-option arguments");
    expect(refused("kv", ["key", "frobnicate", "ns"])).toContain('unknown operation "frobnicate"');
    expect(refused("kv", ["key"])).toContain("missing operation");
    expect(refused("kv", ["key", "get", "k", "--binding", "C", "--namespace-id", "x"])).toContain("not both");
    expect(refused("kv", ["export"])).toContain("exactly one of --binding and --namespace-id");
  });
});

describe("the other commands keep their words", () => {
  test("d1 execute and migrations, and r2 object, go to their own handlers", () => {
    expect(routeStorage("d1", ["execute", "DB", "--command", "SELECT 1"])).toEqual({
      kind: "passthrough",
      handler: "d1-contents",
    });
    expect(routeStorage("d1", ["migrations", "list", "DB"]).kind).toBe("passthrough");
    expect(routeStorage("r2", ["object", "get", "FILES/a"])).toEqual({ kind: "passthrough", handler: "r2-object" });
  });
});

describe("what a Cloud answers with", () => {
  test("every resource verb and every kv contents command has a plain sentence, and the passthroughs have none", () => {
    for (const [product, verbs] of [
      ["kv", ["list", "create", "delete"]],
      ["d1", ["list", "create", "info", "delete"]],
      ["r2", ["list", "create", "info", "delete"]],
      ["queues", ["list", "create", "info", "delete"]],
    ] as const)
      for (const verb of verbs) {
        const args = verb === "list" ? [verb] : [verb, "x"];
        const failure = cloudUnavailable(routeStorage(product, product === "kv" ? ["namespace", ...args] : args))!;
        expect(failure.what, `${product} ${verb}`).toEndWith("is not available on Sproutboat Cloud");
        expect(JSON.stringify(failure)).not.toMatch(/Community|\/api\/| yet/);
        expect(failure.next).toBeDefined();
      }
    for (const args of [
      ["key", "put", "k", "v", "--binding", "C", "--remote"],
      ["key", "list", "--binding", "C", "--remote"],
      ["bulk", "get", "f.json", "--binding", "C", "--remote"],
      ["export", "ns", "--output", "o.json"],
    ])
      expect(cloudUnavailable(routeStorage("kv", args))?.what).toContain("is not available on Sproutboat Cloud");
    // Without --remote a contents command is local, and a Cloud has nothing to say about it.
    expect(cloudUnavailable(routeStorage("kv", ["key", "put", "k", "v", "--binding", "C"]))).toBeUndefined();
    expect(cloudUnavailable(routeStorage("d1", ["execute", "DB"]))).toBeUndefined();
    expect(cloudUnavailable(routeStorage("r2", ["object", "get", "F/a"]))).toBeUndefined();
  });

  test("the failure names the spelling typed, why, and the one command that works instead", () => {
    const failure = (product: "kv" | "d1" | "r2" | "queues", args: string[]) =>
      formatFailure(cloudUnavailable(routeStorage(product, args))!, { color: false });
    expect(failure("kv", ["namespace", "list"])).toEqual([
      "✗ kv namespace list is not available on Sproutboat Cloud",
      "  a KV namespace belongs to the app that declares its binding",
      "  next: sproutboat deploy --dry-run",
    ]);
    expect(failure("kv", ["namespace", "create", "c"])).toEqual([
      "✗ kv namespace create is not available on Sproutboat Cloud",
      "  Sproutboat Cloud creates a KV namespace when you deploy an app that binds one",
      "  next: sproutboat deploy",
    ]);
    expect(failure("d1", ["list"])).toEqual([
      "✗ d1 list is not available on Sproutboat Cloud",
      "  a D1 database belongs to the app that declares its binding",
      "  next: sproutboat d1 execute <BINDING> --remote",
    ]);
    expect(failure("r2", ["bucket", "list"])).toEqual([
      "✗ r2 bucket list is not available on Sproutboat Cloud",
      "  an R2 bucket belongs to the app that declares its binding",
      "  next: sproutboat r2 object get <BINDING>/<key>",
    ]);
    expect(failure("queues", ["list"])).toEqual([
      "✗ queues list is not available on Sproutboat Cloud",
      "  a queue belongs to the app that declares its binding",
      "  next: sproutboat deploy --dry-run",
    ]);
    expect(failure("kv", ["key", "get", "k", "--binding", "C", "--remote"])).toEqual([
      "✗ kv key get --remote is not available on Sproutboat Cloud",
      "  there is no CLI access to a Cloud app's KV keys; use env.<BINDING> from your Worker",
      "  next: run it without --remote to use the local KV that sproutboat dev keeps",
    ]);
  });
});
