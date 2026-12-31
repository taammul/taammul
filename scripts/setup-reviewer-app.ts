// One-time setup for the independent reviewer GitHub App ("Taammul Reviewer").
//   node --import tsx scripts/setup-reviewer-app.ts [--org taammul] [--port 43117]
// Serves a local page that submits a GitHub App manifest to the org's
// "new app" page (browser step: create app + install it on the repo), then
// exchanges the manifest code for credentials and writes:
//   ~/.taammul/secrets/reviewer.pem  (chmod 600)
//   ~/.taammul/reviewer.json
// The reviewer app gets pull_requests: write (post reviews), contents: read,
// checks: read, metadata: read. It cannot push code or merge PRs.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createAppJwt } from "../core/src/github-app.ts";

const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const org = valueOf("--org") ?? "taammul";
const repo = valueOf("--repo") ?? "taammul";
const port = Number.parseInt(valueOf("--port") ?? "43117", 10);
const redirectUrl = `http://127.0.0.1:${port}/callback`;
const state = randomBytes(24).toString("base64url");
const appName = valueOf("--name") ?? "Taammul Reviewer";

const manifest = {
  name: appName,
  url: `https://github.com/${org}/${repo}`,
  redirect_url: redirectUrl,
  public: false,
  default_permissions: {
    pull_requests: "write",
    contents: "read",
    checks: "read",
    metadata: "read",
  },
  default_events: [],
};

let created: { id: number; slug: string; htmlUrl: string; pem: string } | null = null;
let installationId: number | null = null;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px}code{background:#eee;padding:2px 5px;border-radius:4px}a.btn{display:inline-block;background:#1f6feb;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none}button{background:#1f6feb;color:#fff;border:0;padding:10px 16px;border-radius:6px;font-size:16px}</style>
</head><body>${body}</body></html>`;
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

async function pollInstallation(): Promise<void> {
  if (created === null) return;
  const deadline = Date.now() + 15 * 60_000;
  while (installationId === null && Date.now() < deadline) {
    try {
      const jwt = createAppJwt(String(created.id), created.pem);
      // Exact repo installation lookup: only an installation granted this repository counts.
      const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/installation`, {
        headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "User-Agent": "taammul-setup" },
      });
      if (res.ok) {
        const inst = (await res.json()) as { id: number };
        installationId = inst.id;
        const reviewerPath = join(homedir(), ".taammul", "reviewer.json");
        writeFileSync(
          reviewerPath,
          JSON.stringify(
            {
              appId: String(created.id),
              privateKeyPath: "~/.taammul/secrets/reviewer.pem",
              owner: org,
              repo,
              baseBranch: "main",
              installationId,
            },
            null,
            2,
          ) + "\n",
        );
        console.log(`[setup] reviewer app ${created.id} installed on ${org}/${repo} (installation ${installationId})`);
        console.log(`[setup] wrote ~/.taammul/reviewer.json`);
      }
    } catch (err) {
      console.error(`[setup] poll error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (installationId === null) await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  try {
    if (url.pathname === "/" || url.pathname === "/start") {
      const action = `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`;
      const e = esc;
      send(
        res,
        200,
        page(
          "Set up Taammul Reviewer",
          `<h1>Set up the independent reviewer app</h1>
<p>This creates a GitHub App <strong>${e(appName)}</strong> owned by <code>${esc(org)}</code> with:</p>
<ul><li><strong>Pull requests: read &amp; write</strong> (to post APPROVE / REQUEST_CHANGES reviews)</li>
<li><strong>Contents: read</strong>, <strong>Checks: read</strong>, <strong>Metadata: read</strong></li>
<li>No webhooks, no push access, no merge access</li></ul>
<p>You will land on GitHub's "Create GitHub App" page; review and click <strong>Create GitHub App</strong>, then click <strong>Install</strong> and pick <code>${esc(org)}/${esc(repo)}</code>.</p>
<form method="post" action="${action}">
<input type="hidden" name="manifest" value="${e(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub &rarr;</button>
</form>`,
        ),
      );
      return;
    }
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      const returnedState = url.searchParams.get("state");
      if (code === null || returnedState !== state) {
        send(res, 400, page("Error", "<h1>Missing or invalid manifest code/state.</h1>"));
        return;
      }
      const conversion = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
        headers: { Accept: "application/vnd.github+json", "User-Agent": "taammul-setup" },
      });
      if (!conversion.ok) {
        send(res, 502, page("Error", `<h1>Manifest conversion failed (${conversion.status})</h1><pre>${esc(await conversion.text())}</pre>`));
        return;
      }
      const data = (await conversion.json()) as {
        id: number;
        slug: string;
        html_url: string;
        pem: string;
        name: string;
      };
      const secretsDir = join(homedir(), ".taammul", "secrets");
      mkdirSync(secretsDir, { recursive: true });
      const pemPath = join(secretsDir, "reviewer.pem");
      writeFileSync(pemPath, data.pem);
      chmodSync(pemPath, 0o600);
      const reviewerPath = join(homedir(), ".taammul", "reviewer.json");
      writeFileSync(
        reviewerPath,
        JSON.stringify(
          {
            appId: String(data.id),
            privateKeyPath: "~/.taammul/secrets/reviewer.pem",
            owner: org,
            repo,
            baseBranch: "main",
          },
          null,
          2,
        ) + "\n",
      );
      created = { id: data.id, slug: data.slug, htmlUrl: data.html_url, pem: data.pem };
      console.log(`[setup] created app ${data.name} (id ${data.id}, slug ${data.slug})`);
      console.log(`[setup] wrote ~/.taammul/secrets/reviewer.pem and ~/.taammul/reviewer.json`);
      void pollInstallation();
      const installUrl = `https://github.com/apps/${encodeURIComponent(data.slug)}/installations/new`;
      send(
        res,
        200,
        page(
          "Install Taammul Reviewer",
          `<h1>App created — one step left</h1>
<p>Credentials saved to <code>~/.taammul/reviewer.json</code> (app id ${data.id}, slug <code>${esc(data.slug)}</code>).</p>
<p><a class="btn" href="${esc(installUrl)}">Install ${esc(data.name)} on ${esc(org)}/${esc(repo)} &rarr;</a></p>
<p>Choose <strong>Only select repositories</strong> &rarr; <code>${esc(org)}/${esc(repo)}</code>, then click <strong>Install</strong>. This page will detect the installation automatically.</p>
<p id="status">Waiting for installation…</p>
<script>
setInterval(async () => {
  try {
    const r = await fetch('/status'); const j = await r.json();
    if (j.installed) document.getElementById('status').textContent = 'Installed (installation ' + j.installationId + '). You can close this tab and return to the terminal.';
  } catch {}
}, 3000);
</script>`,
        ),
      );
      return;
    }
    if (url.pathname === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ created: created !== null, installed: installationId !== null, installationId }));
      return;
    }
    send(res, 404, page("Not found", "<h1>Not found</h1>"));
  } catch (err) {
    send(res, 500, page("Error", `<h1>Error</h1><pre>${esc(String(err))}</pre>`));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[setup] open http://127.0.0.1:${port}/ in a browser (org: ${org}, repo: ${repo})`);
});

let succeeded = false;
const shutdown = (): void => {
  server.close();
  process.exit(succeeded || installationId !== null ? 0 : 1);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Keep running until installed (max 15 min after creation) or killed.
const startedAt = Date.now();
const watchdog = setInterval(() => {
  if (installationId !== null) {
    clearInterval(watchdog);
    succeeded = true;
    setTimeout(() => shutdown(), 1000);
  } else if (Date.now() - startedAt > 30 * 60_000) {
    clearInterval(watchdog);
    shutdown();
  }
}, 1000);
