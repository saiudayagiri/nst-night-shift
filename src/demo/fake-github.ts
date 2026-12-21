import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { safePath } from "../paths.ts";
import type { GitHubFetch, GitHubRequest, GitHubResponse } from "../tools/github.ts";

/**
 * A GitHub issue tracker that lives in one JSON file (`demo-data/github.json`). The real GitHub
 * client, and so the real Clerk, runs over its `fetch`: create, update, comment and close behave as
 * the seven routes of the real API do. Every change is written to the file (tmp file and rename)
 * before the answer is sent, so a process that is killed keeps what it was told.
 */

export interface DemoIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  /** The text of each comment, oldest first. */
  comments: string[];
  created_at: string;
}

interface Stored {
  issues: DemoIssue[];
  labels: string[];
}

export interface DemoGitHub {
  readonly repo: string;
  readonly fetch: GitHubFetch;
  /** The issues as the file holds them now. */
  issues(): readonly DemoIssue[];
  /** Write requests served by this process (not by an earlier one). */
  readonly writes: () => number;
}

/** The issues in the file at `file`, or none when it is missing or unreadable. */
export function readDemoIssues(file: string): readonly DemoIssue[] {
  return load(file).issues;
}

function guarded(file: string): string {
  return safePath(dirname(file), basename(file));
}

function load(file: string): Stored {
  try {
    const parsed = JSON.parse(readFileSync(guarded(file), "utf8")) as Partial<Stored>;
    return { issues: parsed.issues ?? [], labels: parsed.labels ?? [] };
  } catch {
    return { issues: [], labels: [] };
  }
}

function answer(status: number, body: unknown): GitHubResponse {
  return {
    status,
    headers: { get: (name) => (name.toLowerCase() === "x-ratelimit-remaining" ? "4999" : null) },
    json: () => (body === undefined ? Promise.reject(new SyntaxError("Unexpected end of JSON input")) : Promise.resolve(body)),
  };
}

export function demoGitHub(options: { readonly file: string; readonly repo: string; readonly now?: () => number }): DemoGitHub {
  const { repo } = options;
  const file = guarded(options.file);
  const now = options.now ?? Date.now;
  const prefix = `/repos/${repo}`;
  let writes = 0;

  function save(stored: Stored): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, { flush: true });
    renameSync(tmp, file);
  }

  function json(issue: DemoIssue): unknown {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body === "" ? null : issue.body,
      state: issue.state,
      labels: issue.labels.map((name) => ({ id: 1, name, color: "ededed" })),
      comments: issue.comments.length,
      html_url: `https://github.com/${repo}/issues/${String(issue.number)}`,
      created_at: issue.created_at,
      user: { login: "night-shift-bot" },
    };
  }

  function commentJson(number: number, position: number): { id: number; html_url: string } {
    const id = number * 1000 + position;
    return { id, html_url: `https://github.com/${repo}/issues/${String(number)}#issuecomment-${String(id)}` };
  }

  function handle(url: string, init: GitHubRequest): GitHubResponse {
    const parsed = new URL(url);
    const rest = parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) : "";
    const query = Object.fromEntries(parsed.searchParams);
    const body = (init.body === undefined ? {} : JSON.parse(init.body)) as Record<string, unknown>;
    const stored = load(file);
    const unknownLabels = (labels: unknown): boolean =>
      !Array.isArray(labels) || labels.some((label) => typeof label !== "string" || !stored.labels.includes(label));
    const notFound = answer(404, { message: "Not Found" });
    const invalid = answer(422, { message: "Validation Failed" });

    const issueRoute = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    const issue = issueRoute === null ? undefined : stored.issues.find((candidate) => String(candidate.number) === issueRoute[1]);
    const comments = issueRoute?.[2] !== undefined;

    if (rest === "/issues" && init.method === "GET") {
      const perPage = Number(query.per_page ?? "30");
      const page = Number(query.page ?? "1");
      const state = query.state ?? "open";
      const labels = (query.labels ?? "").split(",").filter((label) => label !== "");
      const matching = stored.issues
        .filter((candidate) => state === "all" || candidate.state === state)
        .filter((candidate) => labels.every((label) => candidate.labels.includes(label)));
      return answer(200, matching.slice((page - 1) * perPage, page * perPage).map(json));
    }
    if (rest === "/issues" && init.method === "POST") {
      if (typeof body.title !== "string" || unknownLabels(body.labels ?? [])) {
        return invalid;
      }
      const created: DemoIssue = {
        number: stored.issues.length + 1,
        title: body.title,
        body: typeof body.body === "string" ? body.body : "",
        state: "open",
        labels: [...((body.labels ?? []) as string[])],
        comments: [],
        created_at: new Date(now()).toISOString(),
      };
      stored.issues.push(created);
      save(stored);
      writes += 1;
      return answer(201, json(created));
    }
    if (issueRoute !== null && !comments && init.method === "PATCH") {
      if (issue === undefined) {
        return notFound;
      }
      if (body.labels !== undefined && unknownLabels(body.labels)) {
        return invalid;
      }
      if (typeof body.body === "string") {
        issue.body = body.body;
      }
      if (body.state === "open" || body.state === "closed") {
        issue.state = body.state;
      }
      if (Array.isArray(body.labels)) {
        issue.labels = [...(body.labels as string[])];
      }
      save(stored);
      writes += 1;
      return answer(200, json(issue));
    }
    if (issueRoute !== null && comments && init.method === "GET") {
      if (issue === undefined) {
        return notFound;
      }
      const perPage = Number(query.per_page ?? "30");
      const page = Number(query.page ?? "1");
      const listed = issue.comments.map((text, index) => ({ ...commentJson(issue.number, index + 1), body: text }));
      return answer(200, listed.slice((page - 1) * perPage, page * perPage));
    }
    if (issueRoute !== null && comments && init.method === "POST") {
      if (issue === undefined || typeof body.body !== "string") {
        return notFound;
      }
      issue.comments.push(body.body);
      save(stored);
      writes += 1;
      return answer(201, commentJson(issue.number, issue.comments.length));
    }
    const labelRoute = /^\/labels\/([^/]+)$/.exec(rest);
    if (labelRoute !== null && init.method === "GET") {
      const name = decodeURIComponent(labelRoute[1] ?? "");
      return stored.labels.includes(name) ? answer(200, { name, color: "ededed" }) : notFound;
    }
    if (rest === "/labels" && init.method === "POST") {
      if (typeof body.name !== "string" || stored.labels.includes(body.name)) {
        return invalid;
      }
      stored.labels.push(body.name);
      save(stored);
      writes += 1;
      return answer(201, { name: body.name, color: body.color });
    }
    return notFound;
  }

  return {
    repo,
    fetch: (url, init) => {
      try {
        return Promise.resolve(handle(url, init));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    issues: () => load(file).issues,
    writes: () => writes,
  };
}
