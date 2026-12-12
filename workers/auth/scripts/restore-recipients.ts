import { approvedEndpoints, eligibleClient } from "../src/lifecycle-policy";
import type { DbClient } from "../src/types";

/** Fail before cutover if registrations drifted or a retained event has no registered recipient.
 * Only operator-managed registration state is compared. Never copy or promote trust from a backup. */
export async function restoreRecipients(db: DbClient): Promise<string> {
  const registrations = await db.execute(`SELECT r.client_id, r.status, (${eligibleClient} AND ${approvedEndpoints}) AS eligible
    FROM lifecycle_recipients r LEFT JOIN oauth_clients c ON c.client_id = r.client_id ORDER BY r.client_id`);
  if (registrations.rows.some((r) => Number(r.eligible) !== 1)) throw new Error("restore_recipient_ineligible");
  const orphan = await db.execute(`SELECT 1 FROM lifecycle_outbox o WHERE o.state IN ('pending', 'dead')
    AND NOT EXISTS (SELECT 1 FROM lifecycle_recipients r WHERE r.client_id = o.recipient) LIMIT 1`);
  if (orphan.rows.length) throw new Error("restore_recipient_missing");
  return JSON.stringify(registrations.rows.map((r) => [r.client_id, r.status]));
}
