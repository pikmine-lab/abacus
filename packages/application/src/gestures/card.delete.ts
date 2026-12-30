import { commitmentsOnCard } from '@abacus/core/services/cards'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'

/** Removes a card nothing was paid with and nothing is billed to. */
export const deleteCard = defineEntry({
  name: 'card.delete',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id }),
  output: z.void(),
  async run({ sql, context }, { id: cardId }) {
    const commitments = await commitmentsOnCard(sql, cardId)
    await ledger.deleteCard(sql, context.userId, cardId, { commitments })
  },
})
