const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

process.env.ADMIN_SECRET = "test-admin-secret";

let server;
let base;

function cookieJar() {
  const cookies = new Map();
  return {
    store(response) {
      const raw = response.headers.getSetCookie?.() || [];
      for (const line of raw) {
        const pair = line.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq === -1) continue;
        cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
      }
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    },
  };
}

async function api(jar, pathname, { method = "GET", body } = {}) {
  const headers = {};
  if (jar?.header()) headers.Cookie = jar.header();
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  jar?.store(response);
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test.before(async () => {
  const { createApp } = await import(
    pathToFileURL(path.join(__dirname, "../lib/app.mjs")).href
  );
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("public vote is closed before start and pages exist", async () => {
  const vote = await api(null, "/api/vote");
  assert.equal(vote.status, 200);
  assert.equal(vote.data.status, "draft");
  assert.equal(vote.data.open, false);
  assert.deepEqual(vote.data.contestants, []);

  const stemmen = await fetch(`${base}/stemmen`);
  assert.equal(stemmen.status, 200);
  assert.match(await stemmen.text(), /Publieksprijs/);

  const prijs = await fetch(`${base}/prijs`);
  assert.equal(prijs.status, 200);
  assert.match(await prijs.text(), /Publieksprijs/);
});

test("admin can run a full vote and public results stay hidden until shown", async () => {
  const admin = cookieJar();
  const register = await api(admin, "/api/register", {
    method: "POST",
    body: {
      name: "Dirk",
      email: "wispelberg@gmail.com",
      password: "wachtwoord1",
      nickname: "Baas",
      consent: true,
    },
  });
  assert.equal(register.status, 200);

  const unlock = await api(admin, "/api/admin/unlock", {
    method: "POST",
    body: { secret: "test-admin-secret" },
  });
  assert.equal(unlock.status, 200);

  const saved = await api(admin, "/api/admin/vote/contestants", {
    method: "PUT",
    body: { names: ["Ada", "Ben", "Cis"] },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.contestants.length, 3);

  const started = await api(admin, "/api/admin/vote/start", { method: "POST", body: {} });
  assert.equal(started.status, 200);
  assert.equal(started.data.status, "open");

  const open = await api(null, "/api/vote");
  assert.equal(open.data.open, true);
  assert.equal(open.data.contestants.length, 3);

  const anonymous = await api(cookieJar(), "/api/vote", {
    method: "POST",
    body: {
      firstId: open.data.contestants[0].id,
      secondId: open.data.contestants[1].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(anonymous.status, 401);

  const voter = cookieJar();
  const voterRegister = await api(voter, "/api/register", {
    method: "POST",
    body: {
      name: "Mila",
      email: "mila@example.com",
      password: "wachtwoord1",
      nickname: "Mila",
      consent: true,
    },
  });
  assert.equal(voterRegister.status, 200);

  const ballot = await api(voter, "/api/vote", {
    method: "POST",
    body: {
      firstId: open.data.contestants[0].id,
      secondId: open.data.contestants[1].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(ballot.status, 200);

  const again = await api(voter, "/api/vote", {
    method: "POST",
    body: {
      firstId: open.data.contestants[1].id,
      secondId: open.data.contestants[0].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(again.status, 409);

  const otherDevice = cookieJar();
  const relogin = await api(otherDevice, "/api/login", {
    method: "POST",
    body: { email: "mila@example.com", password: "wachtwoord1" },
  });
  assert.equal(relogin.status, 200);
  const secondDevice = await api(otherDevice, "/api/vote", {
    method: "POST",
    body: {
      firstId: open.data.contestants[1].id,
      secondId: open.data.contestants[0].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(secondDevice.status, 409);

  const stopped = await api(admin, "/api/admin/vote/stop", { method: "POST", body: {} });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.status, "closed");

  const closed = await api(null, "/api/vote");
  assert.equal(closed.data.open, false);
  assert.equal(closed.data.results, null);

  const late = await api(cookieJar(), "/api/vote", {
    method: "POST",
    body: {
      firstId: open.data.contestants[0].id,
      secondId: open.data.contestants[1].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(late.status, 403);

  const shown = await api(admin, "/api/admin/vote/results", {
    method: "POST",
    body: { show: true },
  });
  assert.equal(shown.status, 200);

  const results = await api(null, "/api/vote");
  assert.equal(results.data.showResults, true);
  assert.equal(results.data.results[0].name, "Ada");
  assert.equal(results.data.results[0].points, 3);
});

test("passwordless registration can vote once with its email", async () => {
  const admin = cookieJar();
  await api(admin, "/api/login", {
    method: "POST",
    body: { email: "wispelberg@gmail.com", password: "wachtwoord1" },
  });
  await api(admin, "/api/admin/unlock", {
    method: "POST",
    body: { secret: "test-admin-secret" },
  });
  await api(admin, "/api/admin/vote/reset", { method: "POST", body: {} });
  const openState = await api(admin, "/api/admin/vote");
  if (openState.data.contestants.length < 3) {
    await api(admin, "/api/admin/vote/contestants", {
      method: "PUT",
      body: { names: ["Ada", "Ben", "Cis"] },
    });
  }
  await api(admin, "/api/admin/vote/start", { method: "POST", body: {} });
  const open = await api(null, "/api/vote");

  const guest = cookieJar();
  const register = await api(guest, "/api/register", {
    method: "POST",
    body: { name: "Jos", email: "jos@example.com" },
  });
  assert.equal(register.status, 200);

  const first = await api(cookieJar(), "/api/vote", {
    method: "POST",
    body: {
      email: "jos@example.com",
      firstId: open.data.contestants[0].id,
      secondId: open.data.contestants[1].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(first.status, 200);

  const again = await api(cookieJar(), "/api/vote", {
    method: "POST",
    body: {
      email: "jos@example.com",
      firstId: open.data.contestants[1].id,
      secondId: open.data.contestants[0].id,
      thirdId: open.data.contestants[2].id,
    },
  });
  assert.equal(again.status, 409);
});

test("guest cannot manage the vote", async () => {
  const denied = await api(null, "/api/admin/vote");
  assert.equal(denied.status, 403);
});
