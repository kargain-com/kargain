-- ADR 0021 writer shape: previous-identity tables plus verifier.last_metadata_change_at.
-- Placeholders: __SCHEMA__ replaced by the harness before apply.

CREATE TABLE IF NOT EXISTS __SCHEMA__.passport (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  entity_origin TEXT NOT NULL DEFAULT 'minted',
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  verifier TEXT NOT NULL DEFAULT '',
  verified_at BIGINT NOT NULL DEFAULT 0,
  token_uri TEXT NOT NULL DEFAULT '',
  last_disputer TEXT NOT NULL DEFAULT '',
  dispute_reason TEXT NOT NULL DEFAULT '',
  dispute_withdrawn_at BIGINT NOT NULL DEFAULT 0,
  last_verification_reset_at BIGINT NOT NULL DEFAULT 0,
  last_metadata_change_at BIGINT NOT NULL DEFAULT 0,
  verification_reset_count INTEGER NOT NULL DEFAULT 0,
  had_dispute BOOLEAN NOT NULL DEFAULT false,
  last_dispute_resolved_at BIGINT NOT NULL DEFAULT 0,
  last_dispute_terminal TEXT NOT NULL DEFAULT '',
  dispute_opened_at BIGINT NOT NULL DEFAULT 0,
  dispute_deposit BIGINT,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS __SCHEMA__.verifier (
  id TEXT PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  category INTEGER NOT NULL DEFAULT 5,
  name TEXT NOT NULL DEFAULT '',
  metadata_uri TEXT NOT NULL DEFAULT '',
  stake_asset TEXT NOT NULL DEFAULT '',
  stake_amount TEXT NOT NULL DEFAULT '0',
  verification_fee BIGINT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT false,
  joined_at BIGINT NOT NULL DEFAULT 0,
  left_at BIGINT NOT NULL DEFAULT 0,
  last_metadata_change_at BIGINT NOT NULL DEFAULT 0
);
