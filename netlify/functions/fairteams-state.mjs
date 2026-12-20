import { getDatabase } from '@netlify/database';
import { admin, getSettings, getUser } from '@netlify/identity';

const headers = { 'Cache-Control': 'private, no-store' };

function json(body, status = 200) {
  return Response.json(body, { status, headers });
}

// Some Functions contexts lack an Identity user even with a valid browser session.
// Only Netlify's own Identity endpoint may authenticate the bearer in that case.
async function resolveSessionUser(request) {
  const sessionUser = await getUser();
  if (sessionUser?.id) return sessionUser;
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ') || !process.env.URL) return null;
  const endpoint = new URL('/.netlify/identity/user', process.env.URL);
  if (endpoint.protocol !== 'https:') return null;
  const response = await fetch(endpoint, {
    headers: { Authorization: authorization },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000)
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error('Identity unavailable');
  const profile = await response.json();
  return {
    id: profile.id,
    email: profile.email,
    confirmedAt: profile.confirmed_at,
    invitedAt: profile.invited_at,
    appMetadata: profile.app_metadata
  };
}

export default async function fairteamsState(request) {
  if (request.method !== 'GET' && request.method !== 'PUT') {
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, PUT' } });
  }
  if (request.method === 'PUT' && request.headers.get('origin') !== new URL(request.url).origin) {
    return json({ message: 'Zugriff verweigert.' }, 403);
  }

  try {
    const sessionUser = await resolveSessionUser(request);
    if (!sessionUser?.id) return json({ message: 'Bitte anmelden.' }, 401);
    // This header can reject a stale tab, but never authorizes a request.
    const expectedId = request.headers.get('x-fairteams-user');
    if (expectedId && expectedId !== sessionUser.id) {
      return json({ message: 'Konto gewechselt. Bitte die Seite neu laden.' }, 409);
    }

    // A user resolved from session claims can lack persisted confirmation data.
    const user = sessionUser.confirmedAt ? sessionUser : await admin.getUser(sessionUser.id);
    if (user?.id !== sessionUser.id || !user.confirmedAt) {
      return json({ message: 'Bitte bestätige deine E-Mail-Adresse.' }, 403);
    }

    const email = user.email?.trim().toLowerCase();
    const provider = user.provider ?? user.appMetadata?.provider
      ?? sessionUser.provider ?? sessionUser.appMetadata?.provider;
    const verifiedEmailAccount = provider === 'email' || (!provider && Boolean(user.invitedAt));
    const db = getDatabase();
    const [existing] = await db.sql`
      SELECT app_state, updated_at, source_user_id FROM fairteamsbuilder.user_states
      WHERE user_id = ${user.id}
    `;

    if (!existing && email && verifiedEmailAccount) {
      const settings = await getSettings();
      if (settings.autoconfirm === false) {
        // The entire claim happens in one SQL statement. Unique source IDs prevent
        // a second Netlify account from taking over the same imported App state.
        await db.sql`
          INSERT INTO fairteamsbuilder.user_states (user_id, app_state, updated_at, source_user_id)
          SELECT ${user.id}, app_state, updated_at, source_user_id
          FROM fairteamsbuilder.pending_user_states WHERE verified_email = ${email}
          ON CONFLICT DO NOTHING
        `;
      }
    }

    if (request.method === 'GET') {
      const state = existing ?? (await db.sql`
        SELECT app_state, updated_at, source_user_id FROM fairteamsbuilder.user_states
        WHERE user_id = ${user.id}
      `)[0];
      return json({ state: state ?? null });
    }

    const type = request.headers.get('content-type')?.split(';')[0];
    if (type !== 'application/json') return json({ message: 'Ungültiges Datenformat.' }, 415);
    const input = await request.text();
    if (new TextEncoder().encode(input).byteLength > 4_000_000) {
      return json({ message: 'Der App-Stand ist zu groß.' }, 413);
    }

    let state;
    try {
      state = JSON.parse(input);
    } catch {
      return json({ message: 'Ungültiger App-Stand.' }, 400);
    }
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return json({ message: 'Ungültiger App-Stand.' }, 400);
    }

    await db.sql`
      INSERT INTO fairteamsbuilder.user_states (user_id, app_state)
      VALUES (${user.id}, ${input}::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET app_state = EXCLUDED.app_state, updated_at = now()
    `;
    return json({ ok: true });
  } catch {
    return json({ message: 'Der Cloud-Stand konnte nicht verarbeitet werden.' }, 503);
  }
}
