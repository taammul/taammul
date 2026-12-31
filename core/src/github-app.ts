// GitHub App authentication + minimal PR API client. JWT (RS256) -> installation
// access token -> scoped REST calls. The bot is a non-admin collaborator: branch
// protection and CODEOWNERS apply to every write it makes.

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const API = "https://api.github.com";

export interface GitHubAppConfig {
  appId: string;
  privateKeyPath: string;
  owner: string;
  repo: string;
  baseBranch?: string;
}

export interface InstallationToken {
  token: string;
  expiresAtMs: number;
  installationId: number;
}

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export function expandHome(path: string): string {
  return path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

export function defaultGitHubConfigPath(): string {
  return `${homedir()}/.taammul/github.json`;
}

export function loadGitHubAppConfig(path = defaultGitHubConfigPath()): GitHubAppConfig | null {
  try {
    const raw = readFileSync(expandHome(path), "utf8");
    const parsed = JSON.parse(raw) as Partial<GitHubAppConfig>;
    if (
      typeof parsed.appId !== "string" ||
      typeof parsed.privateKeyPath !== "string" ||
      typeof parsed.owner !== "string" ||
      typeof parsed.repo !== "string"
    ) {
      return null;
    }
    return {
      appId: parsed.appId,
      privateKeyPath: parsed.privateKeyPath,
      owner: parsed.owner,
      repo: parsed.repo,
      ...(parsed.baseBranch !== undefined ? { baseBranch: parsed.baseBranch } : {}),
    };
  } catch {
    return null;
  }
}

export function createAppJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 30, exp: now + 540, iss: appId })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKeyPem).toString("base64url");
  return `${unsigned}.${signature}`;
}

export interface GitHubCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  htmlUrl?: string;
}

export interface PullRequestInfo {
  number: number;
  htmlUrl: string;
  headSha: string;
}

export interface MergeResult {
  merged: boolean;
  message: string;
  sha: string;
}

type FetchLike = typeof fetch;

export class GitHubAppClient {
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly #appId: string;
  readonly #privateKeyPath: string;
  readonly #fetch: FetchLike;
  #token: InstallationToken | null = null;

  constructor(config: GitHubAppConfig, fetchImpl: FetchLike = fetch) {
    this.#appId = config.appId;
    this.#privateKeyPath = expandHome(config.privateKeyPath);
    this.owner = config.owner;
    this.repo = config.repo;
    this.baseBranch = config.baseBranch ?? "main";
    this.#fetch = fetchImpl;
  }

  async token(): Promise<string> {
    if (this.#token !== null && this.#token.expiresAtMs - Date.now() > 60_000) return this.#token.token;
    const pem = readFileSync(this.#privateKeyPath, "utf8");
    const jwt = createAppJwt(this.#appId, pem);
    const headers = {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "taammul-loop",
    };
    const instRes = await this.#fetch(`${API}/repos/${this.owner}/${this.repo}/installation`, { headers });
    if (!instRes.ok) {
      throw new GitHubApiError(instRes.status, `GitHub App is not installed on ${this.owner}/${this.repo} (${instRes.status})`);
    }
    const inst = (await instRes.json()) as { id: number };
    const tokRes = await this.#fetch(`${API}/app/installations/${inst.id}/access_tokens`, { method: "POST", headers });
    if (!tokRes.ok) throw new GitHubApiError(tokRes.status, `failed to mint installation token (${tokRes.status})`);
    const tok = (await tokRes.json()) as { token: string; expires_at: string };
    this.#token = {
      token: tok.token,
      expiresAtMs: Date.parse(tok.expires_at),
      installationId: inst.id,
    };
    return tok.token;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.token();
    const res = await this.#fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "taammul-loop",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GitHubApiError(res.status, `GitHub API ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async getBranchSha(branch: string): Promise<string> {
    const ref = await this.request<{ object: { sha: string } }>(
      "GET",
      `/repos/${this.owner}/${this.repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    return ref.object.sha;
  }

  async findOpenPullRequest(headBranch: string): Promise<PullRequestInfo | null> {
    const query = encodeURIComponent(`open ${this.owner}:${headBranch}`);
    const pulls = await this.request<
      Array<{ number: number; html_url: string; head: { sha: string }; state: string }>
    >("GET", `/repos/${this.owner}/${this.repo}/pulls?state=open&head=${query}&per_page=10`);
    const match = pulls.find((pull) => pull.state === "open");
    if (!match) return null;
    return { number: match.number, htmlUrl: match.html_url, headSha: match.head.sha };
  }

  async createPullRequest(input: {
    headBranch: string;
    title: string;
    body: string;
    baseBranch?: string;
  }): Promise<PullRequestInfo> {
    const created = await this.request<{ number: number; html_url: string; head: { sha: string } }>(
      "POST",
      `/repos/${this.owner}/${this.repo}/pulls`,
      {
        title: input.title,
        body: input.body,
        head: input.headBranch,
        base: input.baseBranch ?? this.baseBranch,
      },
    );
    return { number: created.number, htmlUrl: created.html_url, headSha: created.head.sha };
  }

  async getCheckRuns(ref: string): Promise<GitHubCheckRun[]> {
    const data = await this.request<{
      check_runs: Array<{ name: string; status: string; conclusion: string | null; html_url?: string }>;
    }>("GET", `/repos/${this.owner}/${this.repo}/commits/${ref}/check-runs?per_page=100`);
    return data.check_runs.map((run) => ({
      name: run.name,
      status: run.status,
      conclusion: run.conclusion,
      ...(run.html_url !== undefined ? { htmlUrl: run.html_url } : {}),
    }));
  }

  async mergePullRequest(number: number, headSha: string): Promise<MergeResult> {
    const result = await this.request<{ merged: boolean; message: string; sha: string }>(
      "PUT",
      `/repos/${this.owner}/${this.repo}/pulls/${number}/merge`,
      { merge_method: "merge", sha: headSha },
    );
    return { merged: result.merged, message: result.message, sha: result.sha };
  }
}
