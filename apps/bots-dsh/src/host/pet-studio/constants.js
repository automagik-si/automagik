export const PROMPT_MAX = 4000
export const REFERENCE_BYTES = 4 * 1024 * 1024
export const BOARD_BYTES = 8 * 1024 * 1024
export const DRAWING_BYTES = 12 * 1024 * 1024
export const DRAWING_UNAVAILABLE = 'The drawing service could not draw this. Try again.'
export const DRAFT_LIMITS = Object.freeze({
  drafts: 5, bytes: 64 * 1024 * 1024, references: 4, referenceBytes: REFERENCE_BYTES,
})
export const OPENAI_IMAGE_MODEL = 'gpt-image-1'
export const GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image'
export const ENV_KEY_NOTE = 'an OPENAI_API_KEY inherited from the environment Automagik was '
  + 'started in is not used for images; to use that key, save it in Settings → Models'
export const refuse = message => Object.assign(new Error(message), { code: 'bot/refused' })
