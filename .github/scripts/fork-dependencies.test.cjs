const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-fork-dependencies-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(script, env, cwd) {
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
      cwd,
    },
  );
  assert.ifError(result.error);
  return result;
}

test("APT failover covers GitHub mirror lists, direct Ubuntu sources, and existing Blacksmith sources", (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "sources.list.d"));
  fs.mkdirSync(path.join(root, "apt.conf.d"));
  fs.writeFileSync(path.join(root, "os-release"), "VERSION_CODENAME=noble\n");
  const sources = {
    "sources.list": [
      "deb http://azure.archive.ubuntu.com/ubuntu/ noble main",
      "deb https://archive.ubuntu.com/ubuntu noble-updates main",
      "deb http://security.ubuntu.com/ubuntu/ noble-security main",
      "deb https://packages.example.invalid/ubuntu noble main",
    ].join("\n"),
    "sources.list.d/ubuntu.sources":
      "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: noble noble-updates\nComponents: main universe\n",
    "sources.list.d/blacksmith.sources":
      "Types: deb\nURIs: mirror+file:/etc/apt/blacksmith-ubuntu-mirrors.txt\nSuites: noble\nComponents: main\n",
  };
  for (const [file, contents] of Object.entries(sources)) {
    fs.writeFileSync(path.join(root, file), contents);
  }
  const action = fs.readFileSync(
    path.join(__dirname, "../actions/setup-apt-mirrors/action.yml"),
    "utf8",
  );
  const step = action.match(/      run: \|\n([\s\S]+)/);
  assert.ok(step);
  const script =
    `sudo() {
      local arg
      local args=()
      for arg in "$@"; do
        if [[ "$arg" == /etc/apt* ]]; then
          args+=("$FIXTURE_APT\${arg#/etc/apt}")
        else
          args+=("$arg")
        fi
      done
      "\${args[@]}"
    }\n` +
    step[1].replace(/^        /gm, "").replace("/etc/os-release", '"$FIXTURE_APT/os-release"');
  const curlCalls = path.join(root, "curl-calls");
  const env = {
    FIXTURE_APT: root.replaceAll("\\", "/"),
    FIXTURE_CURL_CALLS: curlCalls.replaceAll("\\", "/"),
  };
  const withCurl = `curl() {
    local url="\${@: -1}"
    printf '%s\\n' "$url" >> "$FIXTURE_CURL_CALLS"
    [[ "$url" == https://mirror.math.princeton.edu/pub/ubuntu/dists/noble/InRelease ]]
  }\n`;
  const result = run(withCurl + script, env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    fs
      .readFileSync(curlCalls, "utf8")
      .trim()
      .split("\n")
      .map((url) => new URL(url).hostname),
    ["archive.ubuntu.com", "mirrors.edge.kernel.org", "mirror.math.princeton.edu"],
  );
  assert.equal(
    fs.readFileSync(path.join(root, "blacksmith-ubuntu-mirrors.txt"), "utf8"),
    "https://mirror.math.princeton.edu/pub/ubuntu\tpriority:1\n",
  );
  const mirror = "mirror+file:/etc/apt/blacksmith-ubuntu-mirrors.txt";
  assert.equal(
    fs.readFileSync(path.join(root, "sources.list"), "utf8"),
    [
      `deb ${mirror} noble main`,
      `deb ${mirror} noble-updates main`,
      `deb ${mirror} noble-security main`,
      "deb https://packages.example.invalid/ubuntu noble main",
    ].join("\n"),
  );
  assert.equal(
    fs.readFileSync(path.join(root, "sources.list.d/ubuntu.sources"), "utf8"),
    sources["sources.list.d/ubuntu.sources"].replace(
      "mirror+file:/etc/apt/apt-mirrors.txt",
      mirror,
    ),
  );
  assert.equal(
    fs.readFileSync(path.join(root, "sources.list.d/blacksmith.sources"), "utf8"),
    sources["sources.list.d/blacksmith.sources"],
  );
  assert.equal(run(withCurl + script, env).status, 0);
});

test("fork browser dependency checks avoid unnecessary APT installs without masking failures", (t) => {
  const scripts = ["fork-nightly.yml", "fork-pr.yml"].map((file) => {
    const workflow = fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8");
    const step = workflow.match(
      /- name: Install missing Chromium system dependencies\n        run: \|\n((?:          .*\n|\n)+)/,
    );
    assert.ok(step, `${file} must check cached Chromium dependencies`);
    return step[1].replace(/^          /gm, "");
  });
  assert.equal(scripts[0], scripts[1]);
  for (const { browser = true, libraries = "", lddExit = 0, installExit = 0, status, installs } of [
    { status: 0, installs: false },
    { libraries: "libnss3.so => not found", status: 0, installs: true },
    { browser: false, status: 1, installs: false },
    { lddExit: 2, status: 2, installs: false },
    { libraries: "libnss3.so => not found", installExit: 100, status: 100, installs: true },
  ]) {
    const root = fixture(t);
    const cache = path.join(root, ".cache", "ms-playwright", "chromium_headless_shell-1234");
    fs.mkdirSync(cache, { recursive: true });
    if (browser) fs.writeFileSync(path.join(cache, "chrome-headless-shell"), "");
    const calls = path.join(root, "calls");
    const result = run(
      `ldd() { printf '%s\\n' "$FIXTURE_LIBRARIES"; return "$FIXTURE_LDD_EXIT"; }
       node() { printf '%s\\n' "$*" >> "$FIXTURE_CALLS"; return "$FIXTURE_INSTALL_EXIT"; }\n` +
        scripts[0],
      {
        HOME: root.replaceAll("\\", "/"),
        FIXTURE_CALLS: calls.replaceAll("\\", "/"),
        FIXTURE_LIBRARIES: libraries,
        FIXTURE_LDD_EXIT: String(lddExit),
        FIXTURE_INSTALL_EXIT: String(installExit),
      },
    );
    assert.equal(result.status, status, result.stderr);
    assert.equal(
      fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "",
      installs ? "apps/web/node_modules/playwright/cli.js install-deps chromium\n" : "",
    );
  }
});

test("CI keeps fork APT mirrors and saves its Chromium cache only on main pushes", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../workflows/ci.yml"), "utf8");
  function job(name) {
    const start = workflow.search(new RegExp(`^  ${name}:\\n`, "m"));
    assert.notEqual(start, -1, `ci.yml is missing ${name}`);
    const next = workflow.slice(start + 1).match(/\n  [a-z_]+:/);
    return workflow.slice(start, next ? start + 1 + next.index : undefined);
  }

  const web = job("test_web");
  assert.match(web, /runs-on: \$\{\{ github\.repository == 'amv146\/t3code'/);
  assert.match(web, /uses: \.\/\.github\/actions\/setup-apt-mirrors/);
  assert.match(web, /uses: actions\/cache\/restore@/);
  assert.match(
    web,
    /name: Save Chromium\n\s+if: github\.event_name == 'push' && matrix\.shard == 1/,
  );

  const server = job("test_server");
  assert.match(server, /runs-on: \$\{\{ github\.repository == 'amv146\/t3code'/);
  assert.match(server, /uses: \.\/\.github\/actions\/setup-apt-mirrors/);
  assert.match(
    server,
    /if: github\.repository == 'amv146\/t3code' && steps\.changes\.outputs\.test_server != 'false'/,
  );
});

test("the fork nightly preserves the web manifest across the JS bundle artifact", (t) => {
  const workflow = fs.readFileSync(path.join(__dirname, "../workflows/fork-nightly.yml"), "utf8");
  function step(name) {
    const body = workflow.match(
      new RegExp(`- name: ${name}\\n        run: \\|\\n((?:          .*\\n|\\n)+)`),
    );
    assert.ok(body, `fork-nightly.yml is missing ${name}`);
    return body[1].replace(/^          /gm, "");
  }

  const build = fixture(t);
  const wsl = fixture(t);
  const client = path.join("apps", "server", "dist", "client");
  const manifest = path.join(client, ".vite", "manifest.json");
  const payload = '{"index.html":{"file":"assets/index.js"}}';
  fs.mkdirSync(path.join(build, client, ".vite"), { recursive: true });
  fs.writeFileSync(path.join(build, manifest), payload);
  const stage = run(step("Stage web asset manifest"), {}, build);
  assert.equal(stage.status, 0, stage.stderr);

  // The artifact contains the visible handoff file, not the hidden .vite directory.
  fs.mkdirSync(path.join(wsl, client), { recursive: true });
  const handoff = path.join(client, "vite-manifest.release.json");
  fs.copyFileSync(path.join(build, handoff), path.join(wsl, handoff));
  const restore = run(step("Restore web asset manifest"), {}, wsl);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(fs.readFileSync(path.join(wsl, manifest), "utf8"), payload);
  assert.equal(fs.existsSync(path.join(wsl, handoff)), false);
});
