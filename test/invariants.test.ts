import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { assertUtf8NoBom, hasUtf8Bom } from "./static-audit.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const audit = fileURLToPath(new URL("./static-audit.mjs", import.meta.url));
const ids = ["ts-node24", "js-syntax", "asset-registry", "api-routes", "i18n-keys", "db-append-only"];

function tempRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mesh audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(t: TestContext) {
  const root = tempRoot(t);
  for (const name of ["src", "web", "package.json"]) {
    cpSync(join(repo, name), join(root, name), { recursive: true });
  }
  cpSync(join(repo, "test"), join(root, "test"), {
    recursive: true,
    filter: path => path.endsWith(".mjs") || statSync(path).isDirectory(),
  });
  return root;
}

function run(root: string | undefined, expectedStatus: number, only?: string) {
  const args = root === undefined ? [audit] : [audit, "--root", root];
  if (only !== undefined) args.push("--only", only);
  const result = spawnSync(process.execPath, args, {
    cwd: repo,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.signal, null, output);
  assert.equal(result.status, expectedStatus, output);
  return result.stdout;
}

function passes(root?: string) {
  const stdout = run(root, 0);
  const passed = [...stdout.matchAll(/^\[PASS\] ([\w-]+) \(\d+(?:\.\d+)?ms\)$/gm)];
  assert.deepEqual(passed.map(match => match[1]), ids, stdout);
}

function violation(root: string, id: string, file: string, line?: number) {
  const stdout = run(root, 1, id);
  const lines = stdout.split(/\r?\n/);
  const failures = lines.filter(text => text.startsWith("[FAIL] "));
  assert.deepEqual(failures.map(text => text.split(" ")[1]), [id], stdout);
  const prefix = ` - ${id} ${file}:`;
  const diagnostic = lines.find(text => {
    if (!text.startsWith(prefix)) return false;
    const location = text.slice(prefix.length);
    return line === undefined ? /^[1-9]\d* \S/.test(location) : location.startsWith(`${line} `);
  });
  assert.ok(diagnostic, `Expected ${prefix}${line ?? "<line>"}\n${stdout}`);
  return diagnostic;
}

test("all six static checks pass on the repository", () => {
  passes();
});

test("clean fixture accepts empty sources and CRLF comments", t => {
  const root = fixture(t);
  writeFileSync(join(root, "src", "audit-empty.ts"), "");
  writeFileSync(join(root, "web", "audit-empty.js"), "");
  writeFileSync(join(root, "src", "audit-comments.ts"),
    "// enum CommentOnly { Marker }\r\n/* DROP COLUMN comment_only */\r\n");
  passes(root);
});

test("rejects a TypeScript enum in a nested source directory", t => {
  const root = fixture(t);
  mkdirSync(join(root, "src", "audit-fixture"));
  writeFileSync(join(root, "src", "audit-fixture", "enum.ts"),
    "// enum declaration follows\r\nexport enum AuditFixture { One }\r\n");
  violation(root, "ts-node24", "src/audit-fixture/enum.ts", 2);
});

test("rejects an HTML resource absent from the desktop registry", t => {
  const root = fixture(t);
  const file = join(root, "web", "index.html");
  const html = readFileSync(file, "utf8");
  const offset = html.indexOf("</head>");
  assert.ok(offset >= 0, "Expected a head element in web/index.html");
  const before = html.slice(0, offset);
  const resource = "/audit-unregistered.css";
  writeFileSync(join(root, "web", "audit-unregistered.css"), "");
  writeFileSync(file, `${before}<link rel="stylesheet" href="${resource}">\n${html.slice(offset)}`);
  const diagnostic = violation(root, "asset-registry", "web/index.html", before.split("\n").length);
  assert.ok(diagnostic.includes(resource), diagnostic);
});

test("reports the key removed from the English dictionary", t => {
  const root = fixture(t);
  const file = join(root, "web", "i18n.js");
  const source = readFileSync(file, "utf8");
  const english = /^[ \t]*(?:(?:export )?const )?(?:en|"en"|'en')\s*[:=]\s*\{/m.exec(source);
  assert.ok(english, "Expected an English dictionary in web/i18n.js");
  const start = english.index + english[0].length;
  const entry = /^[ \t]*(?:"([\w.-]+)"|'([\w.-]+)'|([\w$]+))\s*:[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')[ \t]*,?[ \t]*(?:\r?\n|$)/m.exec(source.slice(start));
  assert.ok(entry, "Expected a single-line English translation");
  const key = entry[1] ?? entry[2] ?? entry[3];
  const offset = start + entry.index;
  writeFileSync(file, source.slice(0, offset) + source.slice(offset + entry[0].length));
  const diagnostic = violation(root, "i18n-keys", "web/i18n.js");
  assert.ok(diagnostic.includes(key), diagnostic);
});

test("rejects invalid JavaScript syntax", t => {
  const root = fixture(t);
  writeFileSync(join(root, "web", "audit-invalid.js"), "// syntax fixture\nconst value = ;\n");
  violation(root, "js-syntax", "web/audit-invalid.js", 2);
});

test("rejects DROP COLUMN split across CRLF lines", t => {
  const root = fixture(t);
  writeFileSync(join(root, "src", "audit-migration.ts"),
    "export function migrate(db: { exec(sql: string): void }) {\r\n" +
    "  db.exec(`ALTER TABLE audit_fixture DROP\r\n" +
    "    COLUMN obsolete`);\r\n}\r\n");
  violation(root, "db-append-only", "src/audit-migration.ts", 2);
});

for (const [directory, id] of [["src", "ts-node24"], ["web", "js-syntax"]]) {
  test(`fails when --root lacks ${directory}/`, t => {
    const root = fixture(t);
    rmSync(join(root, directory), { recursive: true });
    const stdout = run(root, 1);
    assert.ok(stdout.split(/\r?\n/).some(line => line.startsWith(`[FAIL] ${id} `)), stdout);
  });
}

test("release.json rejects a UTF-8 BOM and accepts plain UTF-8", t => {
  const file = join(tempRoot(t), "release.json");
  const plain = Buffer.from('{"version":"1.6.0","name":"脉思"}\n', "utf8");
  const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain]);
  writeFileSync(file, plain);
  assert.equal(hasUtf8Bom(plain), false);
  assert.doesNotThrow(() => assertUtf8NoBom(file));
  writeFileSync(file, marked);
  assert.equal(hasUtf8Bom(marked), true);
  assert.throws(() => assertUtf8NoBom(file), /BOM/i);
});