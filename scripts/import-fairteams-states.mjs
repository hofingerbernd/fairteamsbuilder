import { gunzipSync } from 'node:zlib';
import { getDatabase } from '@netlify/database';

if (process.env.CONTEXT === 'production') {
  const snapshot = process.env.FAIRTEAMS_MIGRATION_SNAPSHOT;
  const db = getDatabase();
  if (snapshot) {
    const raw = gunzipSync(Buffer.from(snapshot, 'base64'), { maxOutputLength: 4_000_000 }).toString('utf8');
    const records = JSON.parse(raw);
    if (!Array.isArray(records) || records.length !== 2 ||
      new Set(records.map((record) => record.verified_email)).size !== records.length ||
      records.some((record) => !record.source_user_id || !record.verified_email ||
        !record.updated_at || !record.app_state || typeof record.app_state !== 'object' ||
        Array.isArray(record.app_state))) {
      throw new Error('Fair Teams Builder migration snapshot is incomplete.');
    }

    const [result] = await db.sql`
      WITH imported AS (
        INSERT INTO fairteamsbuilder.pending_user_states
          (source_user_id, verified_email, app_state, updated_at)
        SELECT source_user_id, verified_email, app_state, updated_at
        FROM jsonb_to_recordset(${raw}::jsonb) AS snapshot(
          source_user_id uuid, verified_email text, app_state jsonb, updated_at timestamptz
        )
        ON CONFLICT (source_user_id) DO UPDATE SET
          verified_email = EXCLUDED.verified_email,
          app_state = EXCLUDED.app_state,
          updated_at = EXCLUDED.updated_at
        WHERE fairteamsbuilder.pending_user_states.updated_at <= EXCLUDED.updated_at
        RETURNING source_user_id
      )
      SELECT count(*)::int AS imported_count FROM imported
    `;
    console.log(`Fair Teams Builder: ${result.imported_count} app states staged.`);
  }

  const [check] = await db.sql`
    SELECT count(*)::int AS ready FROM fairteamsbuilder.pending_user_states
  `;
  if (check.ready < 2) throw new Error('Fair Teams Builder: app states are missing from the target database.');
}
