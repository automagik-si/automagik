import assert from 'node:assert/strict'

// The Settings nav's order (src/client/settings.js), checked as a rule rather than a list, so a
// page added later needs no edit here: the rows above the bottom pair follow the collator of
// `tag`, digits by value, the page key breaking a tie; the bottom rows are `tail` exactly.
// `rows` are plain { key?, label } in drawn order (a DOM row has no key). Returns the upper
// labels for witness checks.
export function assertNavOrder(rows, tag, tail) {
  const collator = new Intl.Collator([tag, 'en'], { numeric: true })
  const upper = rows.slice(0, rows.length - tail.length)
  const key = row => row.key ?? ''
  const ordered = upper.toSorted((a, b) => collator.compare(a.label, b.label) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  assert.deepEqual(upper.map(row => row.label), ordered.map(row => row.label), 'the pages read in alphabetical order')
  assert.deepEqual(upper.map(key), ordered.map(key), 'equal labels go by page key')
  assert.deepEqual(rows.slice(upper.length).map(row => row.label), tail, 'the bottom pair')
  return upper.map(row => row.label)
}

// The rows of a mounted dialog's nav, in drawn order.
export const navRowsOf = document => [...document.querySelectorAll('nav.bt-settings-nav > button')].map(node => ({ label: node.textContent }))

// `first` and `then` are both listed, `first` above.
export function assertBefore(labels, first, then) {
  assert.ok(labels.includes(first), `${first} is listed`)
  assert.ok(labels.includes(then), `${then} is listed`)
  assert.ok(labels.indexOf(first) < labels.indexOf(then), `${first} comes before ${then}`)
}
