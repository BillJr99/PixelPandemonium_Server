const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const test = require("node:test");
const { runInThisContext } = require("node:vm");
const ts = require("typescript");

const repo = path.join(__dirname, "../..");
const workerPath = path.join(repo, "src/cloudflare-worker.ts");
const { outputText } = ts.transpileModule(readFileSync(workerPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});
const workerExports = {};
runInThisContext(`(function (require, exports) { ${outputText}\n})`, { filename: workerPath })(createRequire(workerPath), workerExports);
const worker = workerExports.default;

const origin = "https://classroom.example";
const code = "fixture-00000000000";
const ownerHeaders = {
  "X-Teacher-Access-Key": "fixture-owner",
  "X-Teacher-Key": "fixture-instance-teacher",
  "X-Instance-Admin-Code": "fixture-instance-admin"
};

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const migration of ["0001_create_schema.sql", "0002_teacher_keys.sql"]) {
    db.exec(readFileSync(path.join(repo, "migrations", migration), "utf8"));
  }
  db.exec("INSERT INTO TEACHER_KEYS (TEACHER_KEY) VALUES ('fixture-owner'), ('fixture-other')");
  db.prepare(`INSERT INTO INSTANCES
    (INSTANCE_CODE, ADMIN_CODE, INSTANCE_NAME, ACCESS_KEY, TEACHER_KEY, PICTURE_ID, TEACHER_NAME, REQUESTED_DATETIME, EXPIRES_AT, TEACHER_ACCESS_KEY)
    VALUES (?, ?, 'Fixture class', 'fixture-student', ?, 'tetris', 'Fixture teacher', '2026-01-01', '9999-12-31', ?)`)
    .run(code, ownerHeaders["X-Instance-Admin-Code"], ownerHeaders["X-Teacher-Key"], ownerHeaders["X-Teacher-Access-Key"]);
  db.prepare("INSERT INTO DATA (DATA, INSTANCE_CODE) VALUES ('fixture replay event', ?)").run(code);

  return {
    ALLOWED_ORIGINS: origin,
    ADMIN_PASSWORD: "fixture-site-admin",
    RATELIMIT: { idFromName: (ip) => ip, get: () => ({ fetch: () => new Response(null, { status: 204 }) }) },
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        function bound(params) {
          return {
            first: () => statement.get(...params) ?? null,
            all: () => ({ results: statement.all(...params) }),
            run: () => ({ meta: { changes: statement.run(...params).changes } })
          };
        }
        return { ...bound([]), bind: (...params) => bound(params) };
      }
    }
  };
}

test("Worker preflight allows both exact teacher dashboard headers", async () => {
  const response = await worker.fetch(new Request(`https://api.example/instance/${code}/admin`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "x-teacher-access-key,x-instance-admin-code,x-teacher-key,x-unapproved"
    }
  }), { ALLOWED_ORIGINS: origin });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  const allowed = response.headers.get("Access-Control-Allow-Headers").toLowerCase().split(/,\s*/);
  for (const header of Object.keys(ownerHeaders)) assert.ok(allowed.includes(header.toLowerCase()), header);
  assert.ok(!allowed.includes("x-unapproved"));
});

test("Worker admin reads require ownership and both instance credentials", async (t) => {
  const env = fixture(t);
  const read = (headers, suffix = `${code}/admin`) => worker.fetch(
    new Request(`https://api.example/instance/${suffix}`, { headers: { Origin: origin, ...headers } }), env
  );

  const owner = await read(ownerHeaders);
  assert.equal(owner.status, 200);
  assert.equal((await owner.json()).rows[0].DATA, "fixture replay event");

  for (const [overrides, error] of [
    [{ "X-Teacher-Access-Key": "fixture-other" }, "Teacher key does not own this instance"],
    [{ "X-Teacher-Access-Key": "" }, "Invalid teacher access key"],
    [{ "X-Teacher-Access-Key": "fixture-unknown" }, "Invalid teacher access key"],
    [{ "X-Instance-Admin-Code": "" }, "Invalid admin code"],
    [{ "X-Teacher-Key": "" }, "Invalid teacher key"]
  ]) {
    const denied = await read({ ...ownerHeaders, ...overrides });
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error });
  }

  const legacyAdmin = await read({}, `${code}/admin?adminPassword=fixture-site-admin&admin=fixture-instance-admin&teacherKey=fixture-instance-teacher`);
  assert.equal(legacyAdmin.status, 200);
  const demo = await read({}, "tetris/admin");
  assert.equal(demo.status, 200);
  assert.equal((await demo.json()).instanceCode, "tetris");
});
