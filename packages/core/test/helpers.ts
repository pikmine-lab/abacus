import { migrate } from '@abacus/platform/migrate'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { closeDb, db } from '../src/db/client.ts'

// Guard against a misconfigured environment wiping the dev database: these
// helpers truncate everything, so they refuse to run anywhere else.
assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

export async function setupDb(): Promise<void> {
  await migrate()
}

export async function truncateAll(): Promise<void> {
  await db()`
    truncate levy_nil_return, levy_modifier, levy, activity_input, threshold, invoice, activity_category_exception,
             financing_installment, movement, card, balance_check, commitment_event, commitment, actor_alias, actor,
             category, activity, account, investment_operation, ledger.cash_entry, asset, instrument,
             identity.user_preference,
             auth_oauth_consent, auth_oauth_access_token, auth_oauth_refresh_token, auth_oauth_client_resource, auth_oauth_client,
             auth_session, auth_account, auth_verification, auth_user
    cascade
  `
}

export async function teardownDb(): Promise<void> {
  await closeDb()
}

export async function seedUser(id = 'user-1'): Promise<string> {
  await db()`
    insert into auth_user (id, name, email, "emailVerified")
    values (${id}, ${`User ${id}`}, ${`${id}@test.local`}, true)
  `
  return id
}

/** The one share of an expense advanced for a single person. */
export async function shareOf(movementId: string): Promise<string> {
  const [share] = await db()<{ id: string }[]>`select id from advance_share where movement_id = ${movementId}`
  if (!share) throw new Error(`No share on movement ${movementId}`)
  return share.id
}
