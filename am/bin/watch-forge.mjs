// Read-only forge queries for am watch. GraphQL batches PRs and activity without prose.
import { createHash } from "node:crypto";
import { forgeHost } from "../workers.js";

const WATCH_RUNS = 20;
const WATCH_FORGE_TIMEOUT = 30_000;
// Shorten the deadline for the stalled subprocess fixture.
const testTimeout = process.env.AUTOMAGIK_HERDR_TEST_ROOTS
  ? Number(process.env.AUTOMAGIK_HERDR_TEST_WATCH_FORGE_TIMEOUT_MS) : NaN;
const forgeTimeout = Number.isInteger(testTimeout) && testTimeout > 0 && testTimeout <= WATCH_FORGE_TIMEOUT
  ? testTimeout : WATCH_FORGE_TIMEOUT;
const WATCH_PR_PAGE = 50;
export const WATCH_PR_LIMIT = 2 * WATCH_PR_PAGE;
export const WATCH_RATE_HOLD = 24 * 60 * 60_000;
const RATE_LIMIT = /HTTP 429|secondary rate.limit|rate.limit(ed|[ _-](exceeded|reached))/i;
const CI_STEP = /(?:^|[^a-z0-9])(?:build(?:ing)?|tests?|testing)(?:$|[^a-z0-9])/i;
const AUXILIARY = /^(?:upload|download|publish|report|collect|cache|restore|setup|set up)\b/i;
const buildOrTest = (name) => typeof name === "string" && !AUXILIARY.test(name.trim())
  && CI_STEP.test(name);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const date = (value) => typeof value === "string" ? Math.max(0, Date.parse(value) || 0) : 0;
export const watchNumber = (value) => positive(value) && value <= 2_147_483_647;
export const watchSha = (value) => typeof value === "string"
  && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
export const watchBranch = (value) => typeof value === "string" && value.length <= 1024
  && /^[^\s\p{Cc}\p{Bidi_Control}]+$/u.test(value);
const nodes = (connection) =>
  Array.isArray(connection?.nodes) ? connection.nodes.filter(Boolean) : [];
const literal = JSON.stringify;

export function watchRepository(tool, remote) {
  const host = forgeHost(remote);
  if (!tool || !host || host.length > 253 || !/^[a-z0-9.-]+$/i.test(host)) return null;
  let path;
  try { path = new URL(remote).pathname; } catch { path = remote.split(/:(.*)/s)[1]; }
  path = path?.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  const parts = path?.split("/");
  if (!parts || path.length > 1024 || (tool === "gh" ? parts.length !== 2 : parts.length < 2)
      || parts.some((part) => !/^[a-z0-9_.-]+$/i.test(part) || /^\.{1,2}$/.test(part))) return null;
  return { tool, host, path, base: `https://${host}/${path}`, github: tool === "gh" };
}

function rateLimit(headers, status, result, data, now) {
  const failure = result.code !== 0 || status >= 400 || data?.errors?.length;
  const text = failure ? `${result.stderr}\n${literal(data?.errors ?? data)}` : "";
  const remaining = headers["x-ratelimit-remaining"] ?? headers["ratelimit-remaining"];
  if (status !== 429 && remaining !== "0" && !(status === 403 && headers["retry-after"])
      && !RATE_LIMIT.test(text) && !/too many requests/i.test(text)) return 0;
  const reset = Number(headers["x-ratelimit-reset"] ?? headers["ratelimit-reset"]) * 1000;
  const retry = headers["retry-after"];
  const until = Math.max(reset || 0, Number(retry) * 1000 + now || date(retry));
  return until > now ? Math.min(until, now + WATCH_RATE_HOLD) : now + 15 * 60_000;
}

export function watchApi(repo, exec, state, now, out) {
  return async (endpoint, query) => {
    if (state.rateLimitUntil > now || out.forgeTimedOut) return null;
    out.forgeCalls++;
    const result = await exec(["api", endpoint, "--hostname", repo.host, "--include",
      ...(query ? ["--method", "POST", "-f", `query=${query}`] : ["--method", "GET"])],
    forgeTimeout);
    if (result.killed) {
      out.forgeTimedOut = true;
      return null;
    }
    const [head, ...tail] = result.stdout.trim().split(/\r?\n\r?\n/);
    const status = Number(/^HTTP\/\S+\s+(\d+)/.exec(head)?.[1]);
    const headers = Object.fromEntries([...head.matchAll(/^([\w-]+):[ \t]*(.+)$/gm)]
      .map(([, key, value]) => [key.toLowerCase(), value.trim()]));
    let data;
    try { data = JSON.parse(status ? tail.join("\n\n") : result.stdout); } catch {}
    const until = rateLimit(headers, status, result, data, now);
    if (until) {
      state.rateLimitUntil = until;
      out.forgeBackoff = true;
    }
    if (result.code !== 0 || status >= 400 || !data || data.errors?.length) {
      // GitHub can return data for other aliases when an explicitly followed number is missing.
      const missing = !(status >= 400) && Array.isArray(data?.errors) && data.errors.length
        && data.errors.every((error) =>
          error.type === "NOT_FOUND" && /^p\d+$/.test(error.path?.at(-1) ?? ""));
      if (!missing) {
        if (!until && status === 403 && repo.github
            && endpoint.startsWith(`repos/${repo.path}/actions/runs`)) out.ciUnavailable = true;
        else if (!until) out.forgeUnavailable = true;
        return null;
      }
    }
    return data;
  };
}

const GH_FIELDS = `
  number state createdAt closedAt mergedAt headRefName headRefOid isCrossRepository mergeable
  author { login }
  commits(last:1) { nodes { commit { oid statusCheckRollup { state
    contexts(first:1) {
      checkRunCountsByState { state count } statusContextCountsByState { state count }
    }
  } } } }
  reviews(last:30, states:[APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
    nodes { id submittedAt author { login } }
  }
  comments(last:30) { nodes { id createdAt author { login } } }
  timelineItems(last:1,itemTypes:[CLOSED_EVENT]) { nodes { ... on ClosedEvent { createdAt } } }
`;
const GL_FIELDS = `
  iid state createdAt closedAt mergedAt sourceBranch diffHeadSha detailedMergeStatus
  sourceProject { fullPath } author { username } headPipeline { status }
  notes(last:20, filter:ONLY_COMMENTS) { nodes { id createdAt author { username } } }
  approvedBy(first:20) { nodes { id username } }
  changeRequesters(first:20) { nodes { id username } }
`;
const GL_RUN_FIELDS = "id createdAt updatedAt status";

function githubReads(repo, branches, numbers, first) {
  const [owner, name] = repo.path.split("/").map(literal);
  const search = literal(`is:pr is:open author:@me repo:${repo.path}`);
  const own = first ? `own:search(type:ISSUE,query:${search},first:${WATCH_PR_PAGE}) {
    nodes { ... on PullRequest { ...WatchPr } }
  }` : "";
  const known = numbers.map((n) => `p${n}:pullRequest(number:${n}) { ...WatchPr }`);
  const heads = branches.map((branch, i) => `
    w${i}:pullRequests(first:5,headRefName:${literal(branch)},orderBy:{
      field:CREATED_AT,direction:DESC
    }) { nodes { ...WatchPr } }
    o${i}:ref(qualifiedName:${literal(`refs/heads/${branch}`)}) {
      associatedPullRequests(first:5,states:OPEN) { nodes { ...WatchPr } }
    }`);
  return `query Watch { viewer { login } ${own} repo:repository(owner:${owner},name:${name}) {
    defaultBranchRef { name } ${known.join(" ")} ${heads.join(" ")}
  } } fragment WatchPr on PullRequest { ${GH_FIELDS} }`;
}

const gitlabQuery = (repo, fields) =>
  `query Watch { repo:project(fullPath:${literal(repo.path)}) { ${fields} } }`;

function gitlabReads(repo, _branches, numbers, first, branch) {
  const known = numbers.length ? `known:mergeRequests(first:${numbers.length},
    iids:${literal(numbers.map(String))}) { nodes { ${GL_FIELDS} } }` : "";
  const ci = first && branch ? gitlabRunsQuery(branch) : "";
  return gitlabQuery(repo, `repository { rootRef } ${known} ${ci}`);
}

async function gitlabWorkerNumbers(repo, api, branches, normalize) {
  const query = gitlabQuery(repo, `heads:mergeRequests(first:${WATCH_PR_LIMIT},sort:CREATED_DESC,
    sourceBranches:${literal(branches)}) {
      nodes { iid state sourceBranch sourceProject { fullPath } }
    }`);
  const heads = (await api("graphql", query))?.data?.repo?.heads;
  if (!Array.isArray(heads?.nodes)) return null;
  const matches = Map.groupBy(nodes(heads).map(normalize).filter((pr) => pr?.match),
    (pr) => pr.branch);
  return new Map(branches.flatMap((branch) => {
    const found = matches.get(branch) ?? [];
    const pr = found.find((pr) => pr.state === "OPEN") ?? found[0];
    return pr ? [[branch, pr.number]] : [];
  }));
}

const gitlabRunsQuery = (branch) =>
  `runs:pipelines(first:${WATCH_RUNS},ref:${literal(branch)}) { nodes { ${GL_RUN_FIELDS} } }`;

function normalizeChecks(item, github, sha) {
  if (!sha) return null;
  if (!github) {
    const pipeline = item.headPipeline;
    if (!pipeline) return "pending";
    // A merged-result pipeline runs on a synthetic SHA. GitLab already resolves headPipeline
    // to the latest pipeline of the MR, including merged-result pipelines.
    return ({ SUCCESS: "green", FAILED: "red" })[pipeline.status] ?? "pending";
  }
  const commit = nodes(item.commits)[0]?.commit;
  if (commit?.oid !== sha) return null;
  const rollup = commit.statusCheckRollup;
  const waiting = /^(PENDING|EXPECTED|REQUESTED|WAITING|QUEUED|IN_PROGRESS)$/;
  const counts = [...(rollup?.contexts?.checkRunCountsByState ?? []),
    ...(rollup?.contexts?.statusContextCountsByState ?? [])];
  if (counts.some(({ state, count }) => count > 0 && waiting.test(state))) return "pending";
  if (rollup?.state === "SUCCESS") return "green";
  return ["ERROR", "FAILURE"].includes(rollup?.state) ? "red" : "pending";
}

function activity(connection, author, timeKey) {
  return nodes(connection).flatMap((item) => {
    const by = item.author?.login ?? item.author?.username;
    const time = date(item[timeKey]);
    if (!time || typeof item.id !== "string") return [];
    const external = Boolean(by && by !== author);
    return [{ id: item.id, time, external }];
  });
}

export function watchActivity(items, previous, since) {
  let time = previous?.time ?? since;
  const seen = new Set(previous?.seen);
  let count = 0;
  for (const item of [...items].sort((a, b) => a.time - b.time)) {
    if (item.time < time) continue;
    const id = createHash("sha256").update(item.id).digest("hex").slice(0, 16);
    if (item.time === time && seen.has(id)) continue;
    if (item.time > time) seen.clear();
    time = item.time;
    if (item.external) {
      seen.add(id);
      count++;
    }
  }
  return { mark: { time, seen: [...seen].slice(-30) }, count };
}

function projectPr(item, repo, normalizedPr) {
  const gh = repo.github;
  const iid = typeof item.iid === "string" && /^\d{1,10}$/.test(item.iid)
    ? Number(item.iid) : item.iid;
  const pr = normalizedPr(gh ? item : { ...item, iid, sha: item.diffHeadSha });
  if (!pr || !watchNumber(pr.number) || !["OPEN", "CLOSED", "MERGED"].includes(pr.state)) {
    return null;
  }
  const author = item.author?.login ?? item.author?.username;
  const sha = watchSha(pr.headRefOid) ? pr.headRefOid : null;
  const match = gh ? item.isCrossRepository === false : item.sourceProject?.fullPath === repo.path;
  const branch = item.headRefName ?? item.sourceBranch;
  const merge = item.mergeable ?? item.detailedMergeStatus;
  return { number: pr.number, state: pr.state, sha, author, branch, match,
    created: date(pr.createdAt), closed: date(pr.mergedAt ?? pr.closedAt),
    lastClose: date(nodes(item.timelineItems)[0]?.createdAt),
    checks: normalizeChecks(item, gh, sha),
    merge: ["CONFLICTING", "CONFLICT"].includes(merge) ? "conflicting"
      : ["MERGEABLE", "MERGEABLE_WITH_WARNINGS"].includes(merge) ? "mergeable" : null,
    reviews: activity(item.reviews, author, "submittedAt"),
    comments: activity(item.comments ?? item.notes, author, "createdAt"),
    approvals: ["approvedBy", "changeRequesters"].flatMap((key) =>
      nodes(item[key]).slice(0, 20).filter((user) => user.username && user.username !== author)
        .map(({ id }) => `${key}:${id}`)),
  };
}

/** At most two batches. Worker heads come only from the current live panes. */
export async function watchPullRequests(repo, api, normalizedPr, numbers, branches, branch, warn) {
  const normalize = (item) => item && projectPr(item, repo, normalizedPr);
  const workers = !repo.github && branches.length
    ? await gitlabWorkerNumbers(repo, api, branches, normalize) : new Map();
  if (!workers) return null;
  if (!repo.github) {
    numbers = [...new Set([...numbers, ...workers.values()])];
    if (numbers.length > WATCH_PR_LIMIT) warn();
    numbers = numbers.slice(0, WATCH_PR_LIMIT);
    branches = [];
  }
  const results = new Map();
  let defaultBranch, pipelines;
  const read = repo.github ? githubReads : gitlabReads;
  for (let offset = 0; offset < Math.max(1, numbers.length, branches.length);
    offset += WATCH_PR_PAGE) {
    const first = offset === 0;
    const ids = numbers.slice(offset, offset + WATCH_PR_PAGE);
    const heads = branches.slice(offset, offset + WATCH_PR_PAGE);
    const response = await api("graphql", read(repo, heads, ids, first, branch));
    const data = response?.data?.repo;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (first) {
      const head = data.defaultBranchRef?.name ?? data.repository?.rootRef;
      if (watchBranch(head)) defaultBranch = head;
      pipelines = data.runs;
      if (repo.github) {
        const own = response.data.own;
        const login = response.data.viewer?.login;
        if (!login || !Array.isArray(own?.nodes)) return null;
        for (const item of nodes(own).slice(0, WATCH_PR_PAGE)) {
          const pr = normalize(item);
          if (pr?.state === "OPEN" && pr.author === login) results.set(pr.number, pr);
        }
      }
    }
    for (const [i, head] of heads.entries()) {
      const candidates = [...nodes(data[`o${i}`]?.associatedPullRequests), ...nodes(data[`w${i}`])]
        .map(normalize).filter((pr) => pr?.match && pr.branch === head);
      const pr = candidates.find((pr) => pr.state === "OPEN") ?? candidates[0];
      if (pr) {
        workers.set(head, pr.number);
        if (!results.has(pr.number)) results.set(pr.number, pr);
      }
    }
    const known = repo.github ? ids.map((n) => data[`p${n}`]) : nodes(data.known);
    for (const item of known) {
      const pr = normalize(item);
      if (pr && ids.includes(pr.number)) results.set(pr.number, pr);
    }
  }
  return { prs: results, workers, branch: defaultBranch,
    pipelines: defaultBranch === branch ? pipelines : null };
}

export async function watchRuns(repo, api, { branch, pipelines }) {
  if (!branch) return [];
  let list;
  if (repo.github) {
    const query = new URLSearchParams({ branch, exclude_pull_requests: "true",
      per_page: WATCH_RUNS });
    const data = await api(`repos/${repo.path}/actions/runs?${query}`);
    list = data?.workflow_runs;
  } else {
    if (!pipelines) {
      const query = `query WatchRuns {
        repo:project(fullPath:${literal(repo.path)}) { ${gitlabRunsQuery(branch)} }
      }`;
      const data = await api("graphql", query);
      pipelines = data?.data?.repo?.runs;
    }
    list = pipelines?.nodes;
  }
  if (!Array.isArray(list)) return null;
  return list.slice(0, WATCH_RUNS).flatMap((run) => {
    const id = repo.github ? run.id : Number(/\/(\d+)$/.exec(run.id)?.[1]);
    const attempt = repo.github && positive(run.run_attempt) ? run.run_attempt : 1;
    const created = date(run.run_started_at ?? run.created_at ?? run.createdAt);
    const finished = date(run.updated_at ?? run.updatedAt);
    if (!positive(id) || !created) return [];
    const state = repo.github ? (run.status === "completed" ? run.conclusion : null)
      : { SUCCESS: "success", FAILED: "failure" }[run.status];
    const result = state === "success" ? "green" : state === "failure" ? "red" : null;
    const key = `${id}:${repo.github ? attempt : finished}`;
    // GitLab returns one default-branch pipeline stream. GitHub interleaves workflows.
    const workflow = repo.github && positive(run.workflow_id) ? run.workflow_id
      : repo.github ? key : "pipelines";
    return [{ id, attempt, created, result, key, workflow }];
  }).sort((a, b) => b.created - a.created || b.id - a.id);
}

export async function watchBuildFailed(repo, api, run) {
  for (let page = 1; page <= 10; page++) {
    const endpoint = repo.github
      ? `repos/${repo.path}/actions/runs/${run.id}/attempts/${run.attempt}/jobs`
      : `projects/${encodeURIComponent(repo.path)}/pipelines/${run.id}/jobs`;
    const data = await api(`${endpoint}?per_page=100&page=${page}`);
    const jobs = repo.github ? data?.jobs : data;
    if (!Array.isArray(jobs)) return null;
    if (repo.github ? jobs.some((job) => job.steps?.some((step) =>
      step.conclusion === "failure" && buildOrTest(step.name)))
      : jobs.some((job) => job.status === "failed" && !job.allow_failure
        && (buildOrTest(job.stage) || buildOrTest(job.name)))) return true;
    if (jobs.length < 100) return false;
  }
  return null;
}
