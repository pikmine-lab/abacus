import type { Entry } from '../entry.ts'
import { correctMovement } from '../gestures/movement.correct.ts'
import { declareMovement } from '../gestures/movement.declare.ts'
import { deleteMovement } from '../gestures/movement.delete.ts'

export { correctMovement, declareMovement, deleteMovement }

/**
 * The entries on movements and balance checks. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const movementEntries: readonly Entry[] = [declareMovement, correctMovement, deleteMovement]
