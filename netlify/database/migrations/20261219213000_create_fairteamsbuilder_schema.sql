CREATE SCHEMA IF NOT EXISTS fairteamsbuilder;

REVOKE ALL ON SCHEMA fairteamsbuilder FROM PUBLIC;

CREATE TABLE fairteamsbuilder.user_states (
  user_id uuid PRIMARY KEY,
  app_state jsonb NOT NULL CHECK (jsonb_typeof(app_state) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Keep the source identity separate until the owner of the verified email
-- has a Netlify Identity account and the state can be assigned to that account.
CREATE TABLE fairteamsbuilder.pending_user_states (
  source_user_id uuid PRIMARY KEY,
  verified_email text NOT NULL UNIQUE,
  app_state jsonb NOT NULL CHECK (jsonb_typeof(app_state) = 'object'),
  updated_at timestamptz NOT NULL,
  CHECK (verified_email = lower(btrim(verified_email)) AND verified_email <> '')
);

REVOKE ALL ON TABLE fairteamsbuilder.user_states FROM PUBLIC;
REVOKE ALL ON TABLE fairteamsbuilder.pending_user_states FROM PUBLIC;
