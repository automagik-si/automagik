import { SKILL_DESCRIPTION_INSTRUCTIONS } from '../../src/host/skill-description.js'

export const CLEAN_REVIEW = '{"findings":[],"overflow":false}'
export const FIXTURE_DESCRIPTION = 'Writes a short fixture note; use when a test needs a skill.'
export const isDescriptionRequest = request => request.system === SKILL_DESCRIPTION_INSTRUCTIONS
export const fixtureDescription = (request, lines = {}) =>
  lines[request.messages[0].content[0].text.split('\n', 4)[2].slice('skill '.length)] ?? FIXTURE_DESCRIPTION

export const assembledReview = (answer = CLEAN_REVIEW, kind = 'stop') => ({
  finish: { kind },
  observedFinish: { kind },
  blocks: () => [{ type: 'text', text: answer }],
})

// Other features exercise their own model paths. Their Skills setup uses a
// clean, isolated reviewer, leaving the fixture's usual dispatch available.
export function stubSkillReviewer(rt, lines = {}) {
  rt.skillReviewModel = async () => 'fixture-review/standard'
  const assemble = rt.assembleLlm
  rt.assembleLlm = async (request, options) => {
    if (isDescriptionRequest(request)) return assembledReview(fixtureDescription(request, lines))
    if (request.tools?.length === 0 && request.system?.startsWith('Review the supplied skill')) return assembledReview()
    return assemble?.(request, options)
  }
}
