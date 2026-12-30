import { commitmentsOnCard } from '@abacus/core/services/cards'
import * as ledger from '@abacus/ledger'
import { compact } from '@abacus/platform'
import { cardOutput } from '../card-output.ts'
import { defineEntry } from '../entry.ts'
import { id } from '../fields.ts'
import { cardInput } from './card.create.ts'

/**
 * Corrects a card; what is absent keeps its value. What is billed to it holds
 * it to its account, as what it paid does.
 */
export const editCard = defineEntry({
  name: 'card.edit',
  kind: 'gesture',
  access: 'owner',
  input: cardInput.partial().extend({ id }),
  output: cardOutput,
  async run({ sql, context }, { id: cardId, ...input }) {
    const commitments = await commitmentsOnCard(sql, cardId)
    return ledger.editCard(sql, context.userId, cardId, compact(input) as ledger.CardEdit, { commitments })
  },
})
