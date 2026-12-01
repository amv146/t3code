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
    }\n` + step[1].replace(/^        /gm, "");
  const env = { FIXTURE_APT: root.replaceAll("\\", "/") };
  const result = run(script, env);
  assert.equal(result.status, 0, result.stderr);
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
  assert.equal(run(script, env).status, 0);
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

test("the Windows release falls back when GitHub cannot serve Jsign but never installs unverified bytes", (t) => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../workflows/release-desktop.yml"),
    "utf8",
  );
  const step = workflow.match(
    /- name: Install jsign\n(?:        [^\n]+\n)*?        run: \|\n((?:          .*\n|\n)+)/,
  );
  assert.ok(step);
  const script =
    `
    curl() {
      local url="\${@: -1}"
      printf '%s\\n' "$url" >> "$RUNNER_TEMP/urls"
      case "$url" in
        https://github.com/*) [[ "$GITHUB_DOWNLOAD" == "true" ]] || return 22 ;;
        https://repo.maven.apache.org/*) [[ "$MAVEN_DOWNLOAD" == "true" ]] || return 22 ;;
        *) return 2 ;;
      esac
      printf 'fixture' > "\${@: -2:1}"
    }
    sha256sum() {
      local hash jar
      read -r hash jar
      [[ -f "$jar" && "$CHECKSUM_VALID" == "true" ]]
    }
  ` + step[1].replace(/^          /gm, "");
  for (const [github, maven, valid, hosts, installed] of [
    [true, false, true, ["github.com"], true],
    [false, true, true, ["github.com", "repo.maven.apache.org"], true],
    [false, false, true, ["github.com", "repo.maven.apache.org"], false],
    [false, true, false, ["github.com", "repo.maven.apache.org"], false],
  ]) {
    const root = fixture(t);
    const envFile = path.join(root, "github-env");
    const result = run(script, {
      RUNNER_TEMP: root.replaceAll("\\", "/"),
      GITHUB_ENV: envFile.replaceAll("\\", "/"),
      GITHUB_DOWNLOAD: String(github),
      MAVEN_DOWNLOAD: String(maven),
      CHECKSUM_VALID: String(valid),
    });
    assert.deepEqual(
      fs
        .readFileSync(path.join(root, "urls"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((url) => new URL(url).hostname),
      hosts,
    );
    assert.equal(result.status === 0, installed, result.stderr);
    assert.equal(fs.existsSync(path.join(root, "jsign", "jsign")), installed);
    assert.equal(fs.existsSync(envFile), installed);
  }
});
