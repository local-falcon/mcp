import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { execSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { licenceOf, noticesFor, NOTICES_FILE } from "./notices.js";
import { noWaiting } from "./src/testClock.js";

// External I/O is replaced at the HTTP boundary: no test can reach the live API.
mock.module("node-fetch", () => ({
  default: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); },
}));
const { commands, helpText, run } = await import("./src/commands.js");
const { EXIT } = await import("./src/errors.js");
const { testIo } = await import("./src/testIo.js");

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const pkg = JSON.parse(read("packages/cli/package.json"));

/** The files npm would publish from a folder. Nothing is written or sent. */
function packed(cwd: string): string[] {
  const [{ files }] = JSON.parse(execSync("npm pack --dry-run --json --ignore-scripts", { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  return files.map((file: { path: string }) => file.path).sort();
}

/** A copy of the package, built from the current source, so that the test needs no build and changes none. */
let copy: string;
let bundle: string;
beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "localfalcon-package-"));
  mkdirSync(join(copy, "home"));
  const vite = join(root, "node_modules/vite/bin/vite.js");
  const built = spawnSync("node", [vite, "build", "--outDir", join(copy, "dist"), "--logLevel", "error"], { cwd: here, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`The build failed:\n${built.stderr}`);
  for (const file of ["package.json", "README.md", "LICENSE"]) copyFileSync(join(here, file), join(copy, file));
  bundle = readFileSync(join(copy, "dist/cli.js"), "utf8");
}, 60_000);
afterAll(() => rmSync(copy, { recursive: true, force: true }));

describe("the package", () => {
  test("says where it comes from in the form npm compares with the repository, and has one command", () => {
    expect(pkg).toMatchObject({
      name: "localfalcon",
      repository: { type: "git", url: "git+https://github.com/local-falcon/mcp.git", directory: "packages/cli" },
      publishConfig: { access: "public" },
    });
    expect(pkg.bin).toEqual({ localfalcon: "dist/cli.js" });
  });

  test("holds only the bundle, the licences of what is in it, the README, its own licence and package.json", () => {
    expect(packed(copy)).toEqual(["LICENSE", "README.md", `dist/${NOTICES_FILE}`, "dist/cli.js", "package.json"]);
    expect(pkg.files).toContain(`dist/${NOTICES_FILE}`);
  }, 30_000);

  test("installs nothing else and runs nothing when installed", () => {
    for (const name of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]) {
      expect(pkg).not.toHaveProperty(name);
    }
    for (const name of ["preinstall", "install", "postinstall", "prepare"]) expect(pkg.scripts ?? {}).not.toHaveProperty(name);
  });

  test("has the licence of the repository", () => {
    expect(read("packages/cli/LICENSE")).toBe(read("LICENSE"));
  });
});

describe("the licences of other packages", () => {
  test("are there for every package in the bundle, whole", () => {
    const notices = readFileSync(join(copy, "dist", NOTICES_FILE), "utf8");
    // The bundler marks where each module starts.
    const names = new Set([...bundle.matchAll(/^\/\/(?:#region)? .*node_modules\/((?:@[^/]+\/)?[^/]+)\//gm)].map((match) => match[1]));
    expect(names.size).toBeGreaterThan(5);
    expect([...notices.matchAll(/^-{72}\n(\S+) \d/gm)].map((match) => match[1])).toEqual([...names].sort());
    for (const name of names) {
      const { version, text } = licenceOf(join(root, "node_modules", name));
      expect(text).toMatch(/Copyright \(c\)[^]*Permission is hereby granted[^]*WITHOUT WARRANTY/);
      expect(notices).toContain(`${name} ${version}\n\n${text}\n`);
    }
  });

  /** The notices for one module of a made-up package. */
  const noticesWith = (files: Record<string, string>) => {
    const folder = join(copy, "made-up/node_modules/@scope/example");
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries({ "package.json": '{"name":"@scope/example","version":"1.2.3"}', ...files })) writeFileSync(join(folder, name), text);
    return noticesFor([join(folder, "lib/index.js"), join(here, "src/main.ts")]);
  };
  const LICENCE = "Copyright (c) 2020 Someone &lt;a@example.com&gt;\n\nPermission is hereby granted.";

  test("can be in a file, or under a heading of the README", () => {
    expect(noticesWith({ "LICENCE.txt": LICENCE })).toContain("@scope/example 1.2.3\n\nCopyright (c) 2020 Someone");
    for (const heading of ["## License", "License\n-------"]) {
      const notices = noticesWith({ "README.md": `# Example\n\n${heading}\n\n${LICENCE}\n\n[link]: https://example.com\n` });
      expect(notices).toEndWith("Copyright (c) 2020 Someone <a@example.com>\n\nPermission is hereby granted.\n");
      expect(notices).not.toContain("# Example");
    }
  });

  test.each<[string, Record<string, string>]>([
    ["nothing", {}],
    ["only its name in the README", { "README.md": "# Example\n\n## License\n\nMIT\n" }],
    ["no copyright line", { LICENSE: "Permission is hereby granted, provided that the above copyright notice is kept." }],
    ["an empty file", { LICENSE: "" }],
  ])("stop the build when a package has %s", (_name, files) => {
    expect(() => noticesWith(files)).toThrow("@scope/example is in the bundle, but no license text");
  });
});

describe("the bundle", () => {
  const built = (...args: string[]) =>
    spawnSync("node", [join(copy, "dist/cli.js"), ...args], {
      input: "", encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: join(copy, "home"), USERPROFILE: join(copy, "home") },
    });

  test("prints the version in package.json", () => {
    expect(built("--version")).toMatchObject({ status: 0, stdout: `${pkg.version}\n`, stderr: "" });
  });

  test("shows help and ends when run alone with its input piped", () => {
    const r = built();
    expect(r.status).toBe(EXIT.ok);
    expect(r.stdout).toStartWith("Usage: localfalcon <command>");
  });

  test("refuses an unknown command", () => {
    expect(built("no-such-command")).toMatchObject({ status: EXIT.usage, stdout: "" });
  });

  test("imports only what Node has built in", () => {
    const code = bundle.replace(/^\s*(\/\/|\/?\*).*$/gm, "");
    const names = [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\b(?:__)?require\s*\(\s*)(["'])([^"'\n]+)\1/g)].map((match) => match[2]);
    expect(names).toContain("node:https");
    // Asked of Node itself: Bun counts packages of its own as built in.
    const script = 'const { isBuiltin } = require("node:module"); console.log(JSON.stringify(process.argv.slice(1).filter((name) => !isBuiltin(name))))';
    const missing = (list: string[]) => JSON.parse(spawnSync("node", ["-e", script, ...new Set(list)], { encoding: "utf8" }).stdout);
    expect(missing(["ws", "undici", "node:fs"])).toEqual(["ws", "undici"]);
    expect(missing(names)).toEqual([]);
  });

  test("names no host but Local Falcon's, this computer, and links that are only shown", () => {
    // Addresses in comments do not start with a quote.
    const hosts = new Set([...bundle.matchAll(/["'`]https?:\/\/([^/"'`:\s]+)/g)].map((match) => match[1]));
    const shown = ["www.localfalcon.com", "github.com"];
    expect([...hosts].filter((host) => !shown.includes(host)).sort()).toEqual(["127.0.0.1", "api.localfalcon.com", "mcp.localfalcon.com"]);
  });

  test("waits as long as a reply asks before it tries a read again", () => {
    // Stands in for the API inside the process that is tested. Nothing else can be connected to.
    const preload = join(copy, "preload.mjs");
    writeFileSync(preload, `
      import http from "node:http";
      import https from "node:https";
      import { once } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      let requests = 0;
      const server = http.createServer((_request, response) => {
        if (++requests < 4) response.writeHead(429, { "retry-after": "0" }).end('{"code":429,"success":false,"message":"Too many."}');
        else response.end('{"code":200,"success":true,"data":{"credits":{"total_usable_credits":7}}}');
      }).listen(0, "127.0.0.1").unref();
      await once(server, "listening");
      https.request = (_url, { agent, ...options }) => http.request({ ...options, protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", port: server.address().port });
      syncBuiltinESMExports();
    `);
    const started = performance.now();
    const r = spawnSync("node", ["--import", pathToFileURL(preload).href, join(copy, "dist/cli.js"), "account"], {
      input: "", encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: join(copy, "home"), USERPROFILE: join(copy, "home"), LOCAL_FALCON_API_KEY: "test-only-key" },
    });
    expect(r).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(r.stdout).credits).toBe(7);
    // Without being asked, the waits come to seven seconds.
    expect(performance.now() - started).toBeLessThan(6_000);
  }, 30_000);

  test("ends once its work is done, even if a request it gave up on is still open", () => {
    // Answers everything but the balance, which stops after its headers. Long waits are cut short.
    const preload = join(copy, "stalled.mjs");
    writeFileSync(preload, `
      import http from "node:http";
      import https from "node:https";
      import { once } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      const wait = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...rest) => wait(fn, Math.min(ms, 200), ...rest);
      const server = http.createServer((request, response) => {
        if (request.url.startsWith("/v2/account")) return response.writeHead(200).write('{"code":200,');
        response.end('{"code":200,"success":true,"data":{"report_key":"k1","status":"pending"}}');
      }).listen(0, "127.0.0.1").unref();
      await once(server, "listening");
      https.request = (_url, { agent, ...options }) => http.request({ ...options, protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", port: server.address().port });
      syncBuiltinESMExports();
    `);
    const argv = ["scan", "run", "--place-id", "ChIJexample123abc456", "--keyword", "pizza", "--grid", "3", "--radius", "1", "--lat", "1", "--lng", "2", "--max-credits", "9"];
    const r = spawnSync("node", ["--import", pathToFileURL(preload).href, join(copy, "dist/cli.js"), ...argv], {
      input: "", encoding: "utf8", timeout: 15_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: join(copy, "home"), USERPROFILE: join(copy, "home"), LOCAL_FALCON_API_KEY: "test-only-key" },
    });
    expect(r).toMatchObject({ status: 0, signal: null });
    expect(r.stderr).toContain("Your balance could not be read.");
    expect(JSON.parse(r.stdout).report_key).toBe("k1");
  }, 20_000);

  test("leaves out the usage recorder, and never signs other apps out", () => {
    expect(bundle).not.toContain("telemetry/writer");
    expect(bundle).not.toContain("/oauth/revoke");
  });
});

describe("the MCP server's packages", () => {
  test("hold nothing from packages/", () => {
    const files = packed(root);
    expect(files).toContain("package.json");
    expect(files.filter((file) => file.startsWith("packages/") || file.startsWith("dist/packages/"))).toEqual([]);
    expect(read(".mcpbignore").split("\n")).toContain("/packages/");
  }, 30_000);

  test("are not built from packages/", () => {
    const listed = execSync("node node_modules/typescript/bin/tsc --noCheck --listFilesOnly", { cwd: root, encoding: "utf8" });
    expect(listed).toContain("localfalcon.ts");
    expect(listed).not.toContain("/packages/cli/");
  }, 30_000);
});

/** The words of a README command. It is for a person to read, so only simple quoting is allowed; what is after < is a file. */
function words(line: string): string[] {
  const command = line.replace(/\s+[<|].*$/, "");
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
}

/** Every command in some Markdown, in a code block or in the text. */
function commandsIn(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^```\w*\n([\s\S]*?)^```$/gm)].flatMap((match) => match[1].split("\n"));
  const inline = [...markdown.replace(/^```[\s\S]*?^```$/gm, "").matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
  return [...blocks, ...inline].map((line) => line.trim().replace(/^npx localfalcon\b/, "localfalcon")).filter((line) => /^localfalcon\b/.test(line));
}

/** Runs a command as in a terminal, with no connection, and returns what is wrong with how it is written. */
async function mistakeIn(line: string): Promise<string | undefined> {
  const { io, written } = testIo({ stdoutTty: true, home: join(copy, "home"), readStdin: async () => "test-only-key", env: { LOCAL_FALCON_API_KEY: "test-only-key" } });
  const code = await run(words(line).slice(1), io);
  return code === EXIT.usage ? written.stderr : undefined;
}

describe("the README", () => {
  beforeEach(noWaiting.begin);
  afterEach(noWaiting.end);

  test("has only commands that the tool accepts", async () => {
    const lines = commandsIn(read("packages/cli/README.md"));
    expect(lines.length).toBeGreaterThan(15);
    for (const line of lines) expect([line, await mistakeIn(line)]).toEqual([line, undefined]);
  });

  test.each([
    "localfalcon scan start",
    "localfalcon scan run --keyword pizza",
    "localfalcon scan estimate --grid 8",
    "localfalcon reports get 1a2b3c4d5e6f7a8 9f8e7d6c5b4a321",
    "localfalcon reports list --no-such-option",
    "localfalcon campaigns wait 1a2b3c4d5e6f7a8 --timeout soon",
  ])("would fail with %p in it", async (line) => {
    expect(commandsIn(`Text\n\n\`\`\`bash\n${line}\n\`\`\`\n`)).toEqual([line]);
    expect(commandsIn(`Run \`${line}\` first.`)).toEqual([line]);
    expect(await mistakeIn(line)).toBeString();
  });

  // An example with a start that has passed would run right away. The other dates look back.
  test("and help have only starts that lie far ahead", () => {
    const examples = [read("packages/cli/README.md"), ...commands.map((c) => helpText(c.path))].flatMap((text) => text.split("\n"));
    const dates = examples.flatMap((line) => [...line.matchAll(/(--[a-z-]+)[= ](\d{4}-\d{2}-\d{2})/g)].map(([, option, date]) => ({ option, date })));
    const starts = dates.filter(({ option }) => option === "--start-date");
    expect(starts.length).toBeGreaterThanOrEqual(3);
    for (const { date } of starts) expect(date >= "2030-01-01").toBe(true);
    expect([...new Set(dates.map(({ option }) => option))].sort()).toEqual(["--run", "--start", "--start-date"]);
  });

  test("lists every exit code", () => {
    const listed = [...read("packages/cli/README.md").matchAll(/^\| (\d+) \|/gm)].map((match) => Number(match[1]));
    expect(listed).toEqual(Object.values(EXIT));
    for (const path of [[], ["scan", "run"], ["gbp"]]) {
      const help = helpText(path).split("Exit codes:\n")[1];
      expect([...help.matchAll(/^  (\d)  \S/gm)].map((match) => Number(match[1]))).toEqual(Object.values(EXIT));
    }
  });
});
