import { hasSolverRole } from './roles.js'
import { avatarProblem as checkAvatar, isSolverLooks as hasWrittenSolverLook } from './solver-looks.js'

export const isSolverLooks = bot => hasSolverRole(bot) || hasWrittenSolverLook(bot)

export const avatarProblem = (bot, avatar, color) => checkAvatar(bot, avatar, color, isSolverLooks(bot))
