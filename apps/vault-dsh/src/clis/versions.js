// The supported CLI lines: the installer's version gate and each provider's own check use the same rule.
export const supportsBw = version => /^2026\.10\.[1-9]\d*$/.test(version)

export function supportsBws(result) {
  return result.code === 0 && result.stderr === ''
    ? /^bws (2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\+[\w.-]+)?\r?\n?$/.exec(result.stdout)?.[1]
    : undefined
}
