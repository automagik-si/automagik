import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const linux = 'ubuntu-24.04';
const nativeRunners = ['ubuntu-24.04-arm', 'macos-15', 'macos-latest', 'windows-latest'];
const trustedEvents = ['push', 'merge_group', 'workflow_dispatch', 'schedule', 'release'];
const configuredLabel = 'linux-x64-ephemeral';
const configuredLabels = ['self-hosted', 'linux', 'x64'];
const workflowsDir = join(import.meta.dir, '../.github/workflows');
const workflowFiles = readdirSync(workflowsDir).filter((name) => name.endsWith('.yml')).sort();

type Job = {
  'runs-on'?: string;
  uses?: string;
  strategy?: { matrix?: { os?: string[]; include?: { os?: string }[] } | string };
  steps?: { id?: string; run?: string }[];
};
type Workflow = {
  on: string | string[] | Record<string, unknown>;
  jobs: Record<string, Job>;
};

function canonicalRunner(matrix: boolean): string {
  return `\${{
  (${matrix ? "\n    matrix.os == 'ubuntu-24.04' &&" : ''}
    vars.CI_LINUX_RUNNER != '' && (
      github.event_name == 'push' ||
      github.event_name == 'merge_group' ||
      github.event_name == 'workflow_dispatch' ||
      github.event_name == 'schedule' ||
      github.event_name == 'release' ||
      (
        github.event_name == 'pull_request' &&
        github.event.pull_request.head.repo.full_name == github.repository &&
        !github.event.pull_request.head.repo.fork &&
        github.event.pull_request.user.type != 'Bot' &&
        !endsWith(github.actor, '[bot]')
      )
    )
  ) && (
    (startsWith(vars.CI_LINUX_RUNNER, '[') || startsWith(vars.CI_LINUX_RUNNER, '"')) && fromJSON(vars.CI_LINUX_RUNNER)
    || !(startsWith(vars.CI_LINUX_RUNNER, '[') || startsWith(vars.CI_LINUX_RUNNER, '"')) && vars.CI_LINUX_RUNNER
  ) || ${matrix ? 'matrix.os' : "'ubuntu-24.04'"}
}}`;
}

function matrixRunners(file: string, id: string, workflow: Workflow, job: Job): string[] {
  const matrix = job.strategy?.matrix;
  if (typeof matrix !== 'string') {
    return [...(matrix?.os ?? []), ...(matrix?.include?.flatMap(({ os }) => os ?? []) ?? [])];
  }
  if (file !== 'desktop-build.yml' || id !== 'build') return [];

  // The desktop build emits its OS legs from the version job, with Windows optional.
  expect(matrix).toBe('${{ fromJSON(needs.version.outputs.matrix) }}');
  const run = workflow.jobs.version.steps?.find(({ id }) => id === 'targets')?.run ?? '';
  const assignments = [...run.matchAll(/^\s*include(?:\+)?='(,?.+)'$/gm)];
  const legs = assignments.flatMap(([, list]) => JSON.parse(`[${list.replace(/^,/, '')}]`) as { os: string }[]);
  expect(legs.map(({ os }) => os)).toEqual([linux, 'macos-15', 'windows-latest']);
  return legs.map(({ os }) => os);
}

type Context = Record<string, unknown>;
type Expression = () => unknown;

function actionsNumber(value: unknown): number {
  if (value === null || typeof value === 'boolean' || value === '') return Number(value);
  if (typeof value !== 'string') return NaN;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'number' ? parsed : NaN;
  } catch {
    return NaN;
  }
}

function actionsEqual(left: unknown, right: unknown): boolean {
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase();
  const kind = (value: unknown) => value === null ? 'null' : typeof value;
  if (kind(left) === kind(right)) return left === right;
  return (typeof left === 'number' ? left : actionsNumber(left)) ===
    (typeof right === 'number' ? right : actionsNumber(right));
}

// Evaluate the operators used by runs-on, returning operands from && and || and evaluating
// function arguments and property lookups only when their branch is reached.
function evaluateRunner(source: string, context: Context): unknown {
  expect(source.startsWith('${{') && source.endsWith('}}')).toBe(true);
  const tokens = source.slice(3, -2).match(/'(?:[^']|'')*'|[a-z][\w.-]*|&&|\|\||==|!=|\S/gi) ?? [];
  let position = 0;

  function consume(token: string) {
    if (tokens[position++] !== token) throw new Error(`Expected ${token} in runs-on expression`);
  }

  function primary(): Expression {
    const token = tokens[position++];
    if (token === '!') {
      const operand = primary();
      return () => !operand();
    }
    if (token === '(') {
      const expression = parse();
      consume(')');
      return expression;
    }
    if (token?.startsWith("'")) return () => token.slice(1, -1).replaceAll("''", "'");
    if (!token?.match(/^[a-z][\w.-]*$/i)) throw new Error(`Unexpected token in runs-on: ${token}`);

    if (tokens[position] !== '(') {
      return () => token.split('.').reduce<unknown>((value, key) => {
        return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
          ? (value as Context)[key] : '';
      }, context);
    }

    consume('(');
    const first = parse();
    if (token === 'fromJSON') {
      consume(')');
      return () => JSON.parse(String(first()));
    }
    if (token !== 'startsWith' && token !== 'endsWith') throw new Error(`Unexpected function in runs-on: ${token}`);
    consume(',');
    const second = parse();
    consume(')');
    return () => String(first() ?? '').toLowerCase()[token](String(second() ?? '').toLowerCase());
  }

  const precedence: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3 };
  function parse(minimumPrecedence = 1): Expression {
    let expression = primary();
    while ((precedence[tokens[position]] ?? 0) >= minimumPrecedence) {
      const operator = tokens[position++];
      const right = parse(precedence[operator] + 1);
      const left = expression;
      switch (operator) {
        case '||': expression = () => left() || right(); break;
        case '&&': expression = () => left() && right(); break;
        case '==': expression = () => actionsEqual(left(), right()); break;
        case '!=': expression = () => !actionsEqual(left(), right()); break;
      }
    }
    return expression;
  }

  const expression = parse();
  expect(position).toBe(tokens.length);
  return expression();
}

const repository = 'example/project';
const sameRepository = { full_name: repository, fork: false };
const pullRequest = (repo: typeof sameRepository | null = sameRepository, userType = 'User', actor = 'contributor') => ({
  event_name: 'pull_request', repository, actor,
  event: { pull_request: { head: { repo }, user: { type: userType } } },
});
const push = { event_name: 'push' };
const fork = pullRequest({ full_name: 'contributor/project', fork: false });

type Scenario = {
  name: string;
  value?: string;
  github: Context;
  expected: string | string[];
};
const scenarios: Scenario[] = [
  { name: 'unset variable', github: push, expected: linux },
  { name: 'empty variable', value: '', github: push, expected: linux },
  ...trustedEvents.map((event_name) => ({
    name: event_name, value: configuredLabel, github: { event_name }, expected: configuredLabel,
  })),
  { name: 'same-repository human PR', value: configuredLabel, github: pullRequest(), expected: configuredLabel },
  { name: 'JSON string', value: JSON.stringify(configuredLabel), github: push, expected: configuredLabel },
  { name: 'empty JSON string', value: '""', github: push, expected: linux },
  { name: 'JSON array', value: JSON.stringify(configuredLabels), github: push, expected: configuredLabels },
  { name: 'fork PR', value: configuredLabel, github: fork, expected: linux },
  { name: 'same-name fork PR', value: configuredLabel, github: pullRequest({ ...sameRepository, fork: true }), expected: linux },
  { name: 'deleted fork PR', value: configuredLabel, github: pullRequest(null), expected: linux },
  { name: 'bot PR author', value: configuredLabel, github: pullRequest(sameRepository, 'Bot'), expected: linux },
  { name: 'bot actor', value: configuredLabel, github: pullRequest(sameRepository, 'User', 'automation[BOT]'), expected: linux },
  { name: 'unlisted event', value: configuredLabel, github: { event_name: 'workflow_run' }, expected: linux },
  { name: 'fork PR skips JSON parsing', value: '[', github: fork, expected: linux },
];

test('inspects the workflow directory', () => {
  expect(workflowFiles.length).toBeGreaterThan(0);
});

for (const file of workflowFiles) {
  test(`${file} uses portable runner selections and excludes pull_request_target`, () => {
    const workflow = Bun.YAML.parse(readFileSync(join(workflowsDir, file), 'utf8')) as Workflow;
    const triggers = typeof workflow.on === 'string' || Array.isArray(workflow.on)
      ? [workflow.on].flat() : Object.keys(workflow.on);
    expect(triggers).not.toContain('pull_request_target');

    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (job.uses && job['runs-on'] === undefined) continue;
      const name = `${file}:${id}`;
      const runner = job['runs-on'];
      const matrix = matrixRunners(file, id, workflow, job);
      for (const os of matrix) expect([linux, ...nativeRunners], `${name}: matrix OS`).toContain(os);

      if (matrix.length > 0 && !matrix.includes(linux)) {
        expect(runner, name).toBe('${{ matrix.os }}');
        continue;
      }
      if (matrix.length === 0 && nativeRunners.some((os) => os === runner)) continue;

      // This allowlist rejects bare Linux x64, alternate selectors, and any vendor-specific runner.
      expect(runner, name).toBe(canonicalRunner(matrix.includes(linux)));
      const expression = runner!;
      for (const { name: scenario, value, github, expected } of scenarios) {
        const vars = value === undefined ? {} : { CI_LINUX_RUNNER: value };
        expect(evaluateRunner(expression, { vars, github, matrix: { os: linux } }), `${name}: ${scenario}`).toEqual(expected);
        if (matrix.includes(linux)) {
          for (const os of nativeRunners) {
            expect(evaluateRunner(expression, { vars, github, matrix: { os } }), `${name}: ${os}, ${scenario}`).toBe(os);
          }
        }
      }
    }
  });
}
