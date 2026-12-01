/** Tests of the Cloud and Community paths: `kv key | bulk` and `r2 object` are local unless `--remote`, so these add it. */
export function remoteArgs(args: string[]): string[] {
  const kv = args.indexOf("kv");
  const r2 = args.indexOf("r2");
  const contents =
    (kv >= 0 && (args[kv + 1] === "key" || args[kv + 1] === "bulk")) || (r2 >= 0 && args[r2 + 1] === "object");
  const decided = args.some((arg) => arg === "--local" || arg === "--remote" || arg.startsWith("--persist-to"));
  return contents && !decided ? [...args, "--remote"] : args;
}
