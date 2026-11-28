// Read-only forge queries for am watch. GraphQL batches PRs and activity without prose.
import { createHash } from "node:crypto";
import { forgeHost } from "../workers.js";

const WATCH_RUNS = 20;
const WATCH_FORGE_TIMEOUT = 30_000;
const WATCH_SCAN_PAGES = 4;
const WATCH_OPEN_PAGES = 8;
export const WATCH_FORGE_BUDGET = 120_000;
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

export function watchApi(repo, exec, state, now, out, deadline) {
  return async (endpoint, query) => {
    if (state.rateLimitUntil > now || out.forgeTimedOut) return null;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) {
      out.forgeTimedOut = true;
      return null;
    }
    out.forgeCalls++;
    const result = await exec(["api", endpoint, "--hostname", repo.host, "--include",
      ...(query ? ["--method", "POST", "-f", `query=${query}`] : ["--method", "GET"])],
    Math.min(WATCH_FORGE_TIMEOUT, remaining));
    if (result.killed || performance.now() >= deadline) {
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

const PAGE = "pageInfo { hasNextPage endCursor }";
const ACTIVITY_PAGE = "pageInfo { hasPreviousPage startCursor }";
const GH_ACTIVITY = [["reviews", "submittedAt"], ["comments", "createdAt"]];
const githubActivityField = (key, time, before) =>
  `${key}(last:${before ? `50,before:${literal(before)}` : 5}${
    key === "reviews" ? ", states:[APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]" : ""
  }) { nodes { id ${time} author { login } } ${ACTIVITY_PAGE} }`;
const GH_FIELDS = `
  number state createdAt closedAt mergedAt headRefName headRefOid isCrossRepository mergeable
  author { login }
  commits(last:1) { nodes { commit { oid statusCheckRollup { state
    contexts(first:1) {
      checkRunCountsByState { state count } statusContextCountsByState { state count }
    }
  } } } }
  ${GH_ACTIVITY.map(([key, time]) => githubActivityField(key, time)).join("\n")}
`;
const GL_FIELDS = `
  iid state createdAt closedAt mergedAt sourceBranch diffHeadSha detailedMergeStatus
  sourceProject { fullPath } author { username } headPipeline { status }
  notes(last:20, filter:ONLY_COMMENTS) { nodes { id createdAt author { username } } }
  approvedBy(first:20) { nodes { id username } }
  changeRequesters(first:20) { nodes { id username } }
`;
const GH_BRANCH_FIELDS =
  "number state createdAt closedAt mergedAt headRefName headRefOid isCrossRepository";
const GL_RUN_FIELDS = "id createdAt updatedAt status";

const chunks = (values, size) => Array.from({ length: Math.ceil(values.length / size) },
  (_, i) => values.slice(i * size, (i + 1) * size));

function githubRepository(repo, fields) {
  const [owner, name] = repo.path.split("/").map(literal);
  return `repo:repository(owner:${owner},name:${name}) { ${fields} }`;
}

const githubHistory = (branch, after) => `pullRequests(first:${after ? 50 : 5},
  headRefName:${literal(branch)},orderBy:{field:CREATED_AT,direction:DESC}${
    after ? `,after:${literal(after)}` : ""
  }) { nodes { ${GH_BRANCH_FIELDS} } ${PAGE} }`;
const githubNumber = (number, fields = "...WatchPr") =>
  `p${number}:pullRequest(number:${number}) { ${fields} }`;
const githubFragment = `fragment WatchPr on PullRequest { ${GH_FIELDS} }`;

function githubReads(repo, branches, numbers, after, first) {
  const search = literal(`is:pr is:open author:@me repo:${repo.path}`);
  const own = after || first ? `own:search(type:ISSUE,query:${search},first:50
    ${after ? `,after:${literal(after)}` : ""}) {
      ${PAGE} nodes { ... on PullRequest { ...WatchPr } }
    }` : "";
  const watched = numbers.map((n) => githubNumber(n));
  // The history lookup survives branch deletion. The ref lookup finds the same-repo
  // open PRs even when newer PRs with that head name come from forks.
  const workers = branches.map((branch, i) => `
    w${i}:${githubHistory(branch)}
    o${i}:ref(qualifiedName:${literal(`refs/heads/${branch}`)}) {
      associatedPullRequests(first:5,states:OPEN) { nodes { ...WatchPr } }
    }`);
  const fields = `defaultBranchRef { name } ${watched.join(" ")} ${workers.join(" ")}`;
  return `query Watch { viewer { login } ${own} ${githubRepository(repo, fields)} } ${githubFragment}`;
}

function gitlabReads(repo, branches, numbers, after, first, branch) {
  const open = after || first ? `open:mergeRequests(first:10, state:opened
    ${after ? `,after:${literal(after)}` : ""}) { ${PAGE} nodes { ${GL_FIELDS} } }` : "";
  const known = numbers.length ? `known:mergeRequests(first:${numbers.length},
    iids:${literal(numbers.map(String))}) { nodes { ${GL_FIELDS} } }` : "";
  const workers = branches.map((head, i) => `w${i}:mergeRequests(first:5, sort:CREATED_DESC,
    sourceBranches:${literal([head])}) { nodes {
      iid state createdAt closedAt mergedAt sourceBranch diffHeadSha sourceProject { fullPath }
    } }`);
  const ci = first && branch ? gitlabRunsQuery(branch) : "";
  return `query Watch { currentUser { username } repo:project(fullPath:${literal(repo.path)}) {
    repository { rootRef } ${open} ${known} ${workers.join(" ")} ${ci}
  } }`;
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

function activity(connection, author, timeKey, keepWatermark) {
  return nodes(connection).flatMap((item) => {
    const by = item.author?.login ?? item.author?.username;
    const time = date(item[timeKey]);
    if (!time || typeof item.id !== "string") return [];
    const external = Boolean(by && by !== author);
    return external || keepWatermark ? [{ id: item.id, time, external }] : [];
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

function projectPr(item, repo, normalizedPr, full) {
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
  return { number: pr.number, state: pr.state, sha, author, branch, match, full,
    created: date(pr.createdAt), closed: date(pr.mergedAt ?? pr.closedAt),
    checks: full ? normalizeChecks(item, gh, sha) : null,
    merge: ["CONFLICTING", "CONFLICT"].includes(merge) ? "conflicting"
      : ["MERGEABLE", "MERGEABLE_WITH_WARNINGS"].includes(merge) ? "mergeable" : null,
    reviews: activity(item.reviews, author, "submittedAt", gh),
    comments: activity(item.comments ?? item.notes, author, "createdAt", gh),
    approvals: ["approvedBy", "changeRequesters"].flatMap((key) =>
      nodes(item[key]).slice(0, 20).filter((user) => user.username && user.username !== author)
        .map(({ id }) => `${key}:${id}`)),
  };
}

const readGithubPage = async (repo, api, fields, fragment = "") =>
  (await api("graphql", `query Watch { ${githubRepository(repo, fields)} } ${fragment}`))?.data?.repo;

function nextCursor(cursor, seen) {
  if (typeof cursor !== "string" || !cursor || cursor.length > 4096 || seen.has(cursor)) {
    return false;
  }
  seen.add(cursor);
  return true;
}

function readHistory(page, head, add) {
  if (!Array.isArray(page?.nodes)) return false;
  const matching = nodes(page).filter((item) => item.isCrossRepository === false);
  for (const item of matching) add(item, false);
  if (matching.length || !page.pageInfo?.hasNextPage) {
    head.after = null;
    return true;
  }
  head.after = page.pageInfo.endCursor;
  return nextCursor(head.after, head.seen);
}

function activityCheckpoint(connection, pr, key, time, mark, since, previous) {
  if (!Array.isArray(connection?.nodes)) return null;
  const watermark = mark?.time ?? since;
  // Page through the whole equal-time boundary to pick up any unseen IDs there.
  const before = connection.pageInfo?.hasPreviousPage
    && !nodes(connection).some((item) => date(item[time]) < watermark)
    ? connection.pageInfo.startCursor : null;
  const next = watchActivity(activity(connection, pr.author, time, true), mark, since);
  if (previous) {
    next.count += previous.count;
    if (previous.mark.time > next.mark.time) next.mark = previous.mark;
    else if (previous.mark.time === next.mark.time) {
      next.mark.seen = [...new Set([...next.mark.seen, ...previous.mark.seen])].slice(-30);
    }
  }
  return { ...next, before };
}

async function readGithubActivity(repo, api, prs, full, marks, since, progress) {
  const pending = [];
  for (const pr of prs) {
    const item = full.get(pr.number);
    if (!item) continue;
    for (const [key, time] of GH_ACTIVITY) {
      const saved = progress[pr.number]?.[key];
      const mark = marks[pr.number]?.[key];
      const scan = saved ?? activityCheckpoint(item[key], pr, key, time, mark, since);
      if (!scan || (scan.before !== null && !nextCursor(scan.before, new Set()))) return null;
      if (saved || scan.before) (progress[pr.number] ??= {})[key] = scan;
      if (scan.before) pending.push({ pr, key, time, mark, scan, seen: new Set([scan.before]) });
      if (!scan.before) (pr.activity ??= {})[key] = scan;
    }
  }
  let deferred = false;
  for (const batch of chunks([...Map.groupBy(pending, (work) => work.pr.number)], 60)) {
    let more = new Map(batch);
    for (let page = 0; page < WATCH_SCAN_PAGES && more.size; page++) {
      const fields = [...more].map(([number, work]) => githubNumber(number, work
        .map(({ key, time, scan }) => githubActivityField(key, time, scan.before)).join(" ")));
      const data = await readGithubPage(repo, api, fields.join(" "));
      if (!data) return null;
      for (const [number, work] of more) {
        for (const task of work) {
          const { pr, key, time, mark, scan, seen } = task;
          const next = activityCheckpoint(data[`p${number}`]?.[key], pr, key, time, mark, since, scan);
          if (!next || (next.before !== null && !nextCursor(next.before, seen))) return null;
          progress[number][key] = task.scan = next;
          if (!next.before) (pr.activity ??= {})[key] = next;
        }
        const remaining = work.filter(({ scan }) => scan.before);
        if (remaining.length) more.set(number, remaining);
        else more.delete(number);
      }
    }
    if (more.size) deferred = true;
  }
  return !deferred;
}

/** Read one batched page in the usual case. Larger rosters and PR lists use bounded pages. */
export async function watchPullRequests(repo, api, normalizedPr, options) {
  const { branches, tracked, followed, branch, marks, since, progress } = options;
  const numbers = [...new Set([...followed, ...tracked])];
  const gh = repo.github;
  const makeQuery = gh ? githubReads : gitlabReads;
  const n = chunks(numbers, gh ? 60 : 10);
  const b = chunks([...branches].filter(watchBranch), gh ? 40 : 25);
  const result = new Map();
  const full = new Map();
  const history = [];
  const add = (item, details) => {
    const pr = projectPr(item, repo, normalizedPr, details);
    if (!pr) return;
    if (details || !result.has(pr.number)) result.set(pr.number, pr);
    if (gh && details) full.set(pr.number, item);
  };
  const openNumbers = new Set(progress.open?.numbers);
  const cursors = new Set([progress.open?.after]);
  let after = progress.open?.after;
  let login, defaultBranch, pipelines;
  const pages = Math.max(n.length, b.length, 1);
  for (let i = 0; i < pages || after; i++) {
    if (i === WATCH_OPEN_PAGES && after) return { deferred: true };
    const query = makeQuery(repo, b[i] ?? [], n[i] ?? [], after, i === 0, branch);
    const response = await api("graphql", query);
    const data = response?.data?.repo;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const open = gh ? response.data.own : data.open;
    if (gh && (i === 0 || after) && !Array.isArray(open?.nodes)) return null;
    login ??= response.data.viewer?.login ?? response.data.currentUser?.username;
    const head = data.defaultBranchRef?.name ?? data.repository?.rootRef;
    if (watchBranch(head)) defaultBranch ??= head;
    pipelines ??= data.runs;
    nodes(open).forEach((item) => {
      const number = gh ? item.number : Number(item.iid);
      if (watchNumber(number)) openNumbers.add(number);
      add(item, true);
    });
    for (const [key, entry] of Object.entries(data)) {
      if (key === "known") nodes(entry).forEach((item) => add(item, true));
      else if (/^p\d+$/.test(key) && entry) add(entry, true);
      else if (!gh && /^w\d+$/.test(key)) {
        nodes(entry).forEach((item) => add(item, false));
      } else if (/^o\d+$/.test(key)) {
        nodes(entry?.associatedPullRequests).filter((item) => item.isCrossRepository === false)
          .forEach((item) => add(item, true));
      }
    }
    if (gh) for (const [index, branch] of (b[i] ?? []).entries()) {
      const head = { branch, after: null, seen: new Set() };
      if (!readHistory(data[`w${index}`], head, add)) return null;
      const ref = nodes(data[`o${index}`]?.associatedPullRequests);
      if (head.after && !ref.some((pr) => pr.isCrossRepository === false
          && pr.headRefName === branch)) {
        head.after = progress.history[`/${branch}`] ?? head.after;
        head.seen.add(head.after);
        history.push(head);
      } else delete progress.history[`/${branch}`];
    }
    const next = open?.pageInfo;
    if (next?.hasNextPage && !nextCursor(next.endCursor, cursors)) return null;
    after = next?.hasNextPage ? next.endCursor : null;
    if (after) progress.open = { after, numbers: [...openNumbers] };
  }
  let deferred = false;
  for (const batch of chunks(history, 40)) {
    let more = batch;
    for (let page = 0; page < WATCH_SCAN_PAGES && more.length; page++) {
      const fields = more.map(({ branch, after }, i) => `w${i}:${githubHistory(branch, after)}`);
      const data = await readGithubPage(repo, api, fields.join(" "));
      if (!data || !more.every((head, i) => readHistory(data[`w${i}`], head, add))) return null;
      more = more.filter(({ after }) => after);
      for (const { branch, after } of more) progress.history[`/${branch}`] = after;
    }
    if (more.length) deferred = true;
  }
  if (deferred) return { deferred: true };
  const explicit = new Set(followed);
  const known = new Set(tracked);
  const selected = [...result.values()].filter((pr) => explicit.has(pr.number) || known.has(pr.number)
    || (pr.match && branches.has(pr.branch))
    || (pr.state === "OPEN" && login && login === pr.author)).map(({ number }) => number);
  if (gh) {
    const missing = selected.filter((n) => !full.has(n) && result.get(n).state === "OPEN");
    for (const batch of chunks(missing, 60)) {
      const data = await readGithubPage(repo, api, batch.map((n) => githubNumber(n)).join(" "),
        githubFragment);
      if (!data || !batch.every((n) => data[`p${n}`])) return null;
      for (const n of batch) add(data[`p${n}`], true);
    }
  }
  const prs = selected.map((n) => result.get(n));
  if (gh && since) {
    const activityRead = await readGithubActivity(repo, api, prs, full, marks, since, progress.activity);
    if (activityRead === null) return null;
    if (!activityRead) return { deferred: true };
  }
  return { prs, branch: defaultBranch, pipelines: defaultBranch === branch ? pipelines : null };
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

export async function watchBuildFailed(repo, api, run, progress) {
  const start = progress[run.key] ?? 1;
  for (let page = start; page < start + WATCH_SCAN_PAGES; page++) {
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
    progress[run.key] = page + 1;
  }
  return undefined;
}
