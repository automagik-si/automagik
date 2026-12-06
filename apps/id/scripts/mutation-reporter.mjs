import { writeFileSync } from 'node:fs';

// For scripts/mutations.mjs: each failed test's full name and the names of its errors, written
// to ID_MUTATION_REPORT. Structured, so no console colour or report text format decides a kill.
export default class MutationReporter {
  failed = [];
  onTestCaseResult(test) {
    const result = test.result();
    if (result.state === 'failed') {
      this.failed.push({ name: test.fullName, errors: (result.errors ?? []).map(error => error?.name ?? null) });
    }
  }
  onTestRunEnd() {
    writeFileSync(process.env.ID_MUTATION_REPORT, JSON.stringify(this.failed));
  }
}
