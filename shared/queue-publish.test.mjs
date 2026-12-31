import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

for (const mode of ["new", "refresh", "updated", "invalid"]) {
  test(mode, (t) => {
    const root = mkdtempSync(join(tmpdir(), "queue-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const put = (name, value) => writeFileSync(join(root, name), value);
    const get = (name) => readFileSync(join(root, name), "utf8");
    put("cfg", JSON.stringify({root: ".", paths: {plan:"plan", drafts:"draft", article:"article"}}));
    put("plan", "<!-- plan:start -->\n| Дата | Статус | slug |\n|---|---|---|\n| 2027-01-04 | ready | example |\n<!-- plan:end -->");
    const old = mode === "invalid" ? "---\ntitle: Test\n---\ndate: 2000-01-01" : "---\ndate: '2026-12-10'\n---\nold";
    if (mode !== "new") put("article", old);
    put("draft", "---\ndate: 2026-12-31\n" + (mode === "updated" ? "updated: 2026-12-25\n" : "") + "---\nnew\ndate: 2000-01-01");
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL("./queue-publish.mjs", import.meta.url)), "cfg", "--date", ...args], {cwd: root, env: {GITHUB_OUTPUT:""}});
    run("2027-01-03");
    run("2027-01-04", "--dry");
    assert.match(get("plan"), /ready/);
    run("2027-01-05");
    if (mode === "invalid") {
      assert.equal(get("article"), old);
      assert.ok(existsSync(join(root, "draft")));
      assert.match(get("plan"), /ready/);
      return;
    }
    const expected = mode === "new" ? "date: 2027-01-04" : "date: 2026-12-10\nupdated: 2027-01-04";
    assert.equal(get("article"), "---\n" + expected + "\n---\nnew\ndate: 2000-01-01");
    assert.match(get("plan"), /published/);
    assert.deepEqual(JSON.parse(run("2027-01-05")).published, []);
  });
}
