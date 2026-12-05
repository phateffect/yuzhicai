import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpsServer } from "node:https";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GitHttpsFixture {
  directory: string;
  host: string;
  url: string;
  certificate: string;
  authorization: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

function execute(command: string, args: string[]): void {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
}

function hostAddress(): string {
  return "lvh.me";
}

async function writeRegistryProject(source: string, registry: string): Promise<void> {
  await mkdir(join(source, "scripts"), { recursive: true });
  const script = `set -eu
mkdir -p .yuzhicai
printf 'prepared\\n' > .yuzhicai/state.txt
`;
  await writeFile(join(source, "scripts", "prepare.sh"), script);
  await chmod(join(source, "scripts", "prepare.sh"), 0o755);
  await writeFile(join(source, "mise.toml"), `[tasks.prepare]\nrun = "sh scripts/prepare.sh"\n`);
}

export async function createGitHttpsFixture(): Promise<GitHttpsFixture> {
  const directory = await mkdtemp(join(tmpdir(), "yzc-git-https-"));
  const host = hostAddress();
  const source = join(directory, "source");
  const bare = join(directory, "fixture.git");
  const fixtureCaDir = process.env.YZC_FIXTURE_CA_DIR;
  const key = fixtureCaDir ? join(fixtureCaDir, "key.pem") : join(directory, "key.pem");
  const certificate = fixtureCaDir ? join(fixtureCaDir, "certificate.pem") : join(directory, "certificate.pem");
  const authorization = "Bearer test-readonly";
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "README.md"), "# yuzhicai contract fixture\n");
  await writeFile(join(source, "mise.toml"), `[tasks.prepare]\nrun = """\nmkdir -p .yuzhicai\nprintf 'prepared\\n' > .yuzhicai/state.txt\n"""\n`);
  execute("git", ["init", "-b", "main", source]);
  execute("git", ["-C", source, "config", "user.email", "contract@example.test"]);
  execute("git", ["-C", source, "config", "user.name", "yuzhicai contract"]);
  execute("git", ["-C", source, "add", "."]);
  execute("git", ["-C", source, "commit", "-m", "Initial fixture"]);
  execute("git", ["clone", "--bare", source, bare]);
  if (!fixtureCaDir) {
    execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", certificate,
      "-days", "1", "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`]);
  }

  const npmWork = join(directory, "npm-work");
  const wheelWork = join(directory, "wheel-work");
  await mkdir(join(npmWork, "package"), { recursive: true });
  await mkdir(join(wheelWork, "demo"), { recursive: true });
  await mkdir(join(wheelWork, "demo-1.0.0.dist-info"), { recursive: true });
  await writeFile(join(npmWork, "package", "package.json"), '{"name":"demo","version":"1.0.0","main":"index.js"}\n');
  await writeFile(join(npmWork, "package", "index.js"), "module.exports = 'demo';\n");
  await writeFile(join(wheelWork, "demo", "__init__.py"), "VALUE = 'demo'\n");
  await writeFile(join(wheelWork, "demo-1.0.0.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: demo\nVersion: 1.0.0\n");
  await writeFile(join(wheelWork, "demo-1.0.0.dist-info", "WHEEL"), "Wheel-Version: 1.0\nGenerator: contract\nRoot-Is-Purelib: true\nTag: py3-none-any\n");
  await writeFile(join(wheelWork, "demo-1.0.0.dist-info", "RECORD"), "demo/__init__.py,,\n");
  const npmTarball = join(directory, "demo-1.0.0.tgz");
  const wheel = join(directory, "demo-1.0.0-py3-none-any.zip");
  execute("tar", ["-czf", npmTarball, "-C", npmWork, "package"]);
  execute("python3", ["-c", `import shutil; shutil.make_archive('${wheel.slice(0, -4)}', 'zip', '${wheelWork}')`]);
  await writeFile(join(directory, "demo-1.0.0.jar"), "contract jar\n");

  const requests: GitHttpsFixture["requests"] = [];
  const server = createHttpsServer({
    key: await readFile(key),
    cert: await readFile(certificate),
  }, async (request, response) => {
    const url = new URL(request.url ?? "/", `https://${host}`);
    const boundAddress = server.address();
    const boundPort = boundAddress && typeof boundAddress === "object" ? boundAddress.port : 0;
    requests.push({ path: `${url.pathname}${url.search}`, authorization: request.headers.authorization });
    if (request.headers.authorization !== authorization) {
      response.writeHead(401, { "www-authenticate": "Bearer" });
      response.end("read-only authentication required");
      return;
    }
    if (url.pathname === "/maven/com/example/demo/1.0/demo-1.0.pom") {
      response.setHeader("content-type", "application/xml");
      response.end("<project><modelVersion>4.0.0</modelVersion><groupId>com.example</groupId><artifactId>demo</artifactId><version>1.0</version></project>");
      return;
    }
    if (url.pathname === "/maven/com/example/demo/1.0/demo-1.0.jar") {
      response.setHeader("content-type", "application/java-archive");
      response.end(await readFile(join(directory, "demo-1.0.0.jar")));
      return;
    }
    if (url.pathname === "/npm/demo") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name: "demo",
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            name: "demo",
            version: "1.0.0",
            dist: { tarball: `https://${host}:${boundPort}/npm/demo/-/demo-1.0.0.tgz` },
          },
        },
      }));
      return;
    }
    if (url.pathname === "/npm/demo/-/demo-1.0.0.tgz") {
      response.setHeader("content-type", "application/octet-stream");
      response.end(await readFile(npmTarball));
      return;
    }
    if (url.pathname === "/simple/demo/") {
      response.setHeader("content-type", "text/html");
      response.end(`<a href="https://${host}:${boundPort}/pypi/demo-1.0.0-py3-none-any.whl">demo-1.0.0-py3-none-any.whl</a>`);
      return;
    }
    if (url.pathname === "/pypi/demo-1.0.0-py3-none-any.whl") {
      response.setHeader("content-type", "application/octet-stream");
      response.end(await readFile(wheel));
      return;
    }
    if (!url.pathname.startsWith("/fixture.git/")) {
      response.writeHead(404);
      response.end();
      return;
    }
    const child = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: directory,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.searchParams.toString(),
        REQUEST_METHOD: request.method ?? "GET",
        REQUEST_URI: request.url ?? "/",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: request.headers["content-length"] ?? "0",
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
        SERVER_NAME: host,
        SERVER_PORT: String(boundPort),
        HTTPS: "on",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", () => {
      response.writeHead(500);
      response.end();
    });
    child.once("close", () => {
      const separator = stdout.indexOf("\r\n\r\n");
      if (separator < 0) {
        response.writeHead(500);
        response.end(stderr || "git http-backend returned no CGI headers");
        return;
      }
      const headerText = stdout.subarray(0, separator).toString();
      const body = stdout.subarray(separator + 4);
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split("\r\n")) {
        const [name, value] = line.split(/:\s*/, 2);
        if (name?.toLowerCase() === "status" && value) status = Number(value);
        else if (name && value) headers[name.toLowerCase()] = value;
      }
      response.writeHead(status, headers);
      response.end(body);
    });
    request.pipe(child.stdin);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("HTTPS fixture did not bind a port");
  const registry = `https://${host}:${address.port}`;
  await writeRegistryProject(source, registry);
  execute("git", ["-C", source, "add", "."]);
  execute("git", ["-C", source, "commit", "-m", "Add private registry fixture"]);
  await rm(bare, { recursive: true, force: true });
  execute("git", ["clone", "--bare", source, bare]);
  const url = `${registry}/fixture.git`;
  return {
    directory,
    host,
    url,
    certificate,
    authorization,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
