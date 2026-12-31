import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAppJwt,
  GitHubApiError,
  GitHubAppClient,
  loadGitHubAppConfig,
} from "../src/github-app.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

test("createAppJwt produces a verifiable RS256 JWT with the right claims", () => {
  const nowMs = 1_800_000_000_000;
  const jwt = createAppJwt("6479429", pem, nowMs);
  const [header, payload, signature] = jwt.split(".");
  assert.ok(header && payload && signature);
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; iat: number; exp: number };
  assert.equal(claims.iss, "6479429");
  const now = Math.floor(nowMs / 1000);
  assert.equal(claims.iat, now - 30);
  assert.equal(claims.exp, now + 540);
  const valid = cryptoVerify(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
  assert.equal(valid, true);
});

test("loadGitHubAppConfig reads valid config and rejects malformed files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "taammul-ghcfg-"));
  try {
    const path = join(dir, "github.json");
    await writeFile(
      path,
      JSON.stringify({ appId: "6479429", privateKeyPath: "~/.taammul/secrets/app.pem", owner: "taammul", repo: "taammul" }),
    );
    const config = loadGitHubAppConfig(path);
    assert.equal(config?.appId, "6479429");
    assert.equal(config?.repo, "taammul");
    await writeFile(path, JSON.stringify({ appId: 5 }));
    assert.equal(loadGitHubAppConfig(path), null);
    assert.equal(loadGitHubAppConfig(join(dir, "missing.json")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitHubAppClient mints and caches a token, then calls the PR/check APIs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "taammul-ghkey-"));
  const keyPath = join(dir, "app.pem");
  await writeFile(keyPath, pem);
  const calls: string[] = [];
  let pullLookup = 0;
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (url.endsWith("/repos/taammul/taammul/installation")) return json({ id: 199768628 });
    if (url.endsWith("/app/installations/199768628/access_tokens")) {
      return json({ token: "tok-123", expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    if (url.endsWith("/git/ref/heads/main")) return json({ object: { sha: "abc123" } });
    if (url.includes("/pulls?state=open")) {
      pullLookup++;
      return json(
        pullLookup === 1
          ? []
          : [{ number: 5, html_url: "https://github.com/taammul/taammul/pull/5", head: { sha: "abc123" }, state: "open" }],
      );
    }
    if (url.endsWith("/pulls") && method === "POST") {
      return json({ number: 7, html_url: "https://github.com/taammul/taammul/pull/7", head: { sha: "abc123" } }, 201);
    }
    if (url.includes("/commits/abc123/check-runs")) {
      return json({
        check_runs: [{ name: "verify", status: "completed", conclusion: "success", html_url: "https://example/check" }],
      });
    }
    if (url.endsWith("/pulls/7/merge") && method === "PUT") {
      return json({ merged: true, message: "Pull Request successfully merged", sha: "def456" });
    }
    if (url.endsWith("/pulls/9/merge")) {
      return new Response(JSON.stringify({ message: "Required status check verify is expected" }), { status: 405 });
    }
    return new Response("not found", { status: 404 });
  };

  const client = new GitHubAppClient(
    { appId: "6479429", privateKeyPath: keyPath, owner: "taammul", repo: "taammul" },
    fakeFetch,
  );
  try {
    const t1 = await client.token();
    const t2 = await client.token();
    assert.equal(t1, "tok-123");
    assert.equal(t2, "tok-123");
    assert.equal(calls.filter((c) => c.endsWith("/repos/taammul/taammul/installation")).length, 1, "installation lookup happens once");
    assert.equal(calls.filter((c) => c.includes("/access_tokens")).length, 1, "token is cached");

    assert.equal(await client.getBranchSha("main"), "abc123");
    assert.equal(await client.findOpenPullRequest("taammul/cycle-c1"), null);
    const found = await client.findOpenPullRequest("taammul/cycle-c1");
    assert.equal(found?.number, 5);

    const created = await client.createPullRequest({ headBranch: "taammul/cycle-c1", title: "t", body: "b" });
    assert.deepEqual(created, { number: 7, htmlUrl: "https://github.com/taammul/taammul/pull/7", headSha: "abc123" });

    const checks = await client.getCheckRuns("abc123");
    assert.equal(checks[0]?.name, "verify");
    assert.equal(checks[0]?.conclusion, "success");

    const merged = await client.mergePullRequest(7, "abc123");
    assert.equal(merged.merged, true);
    await assert.rejects(client.mergePullRequest(9, "abc123"), (err: unknown) => err instanceof GitHubApiError && err.status === 405);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
