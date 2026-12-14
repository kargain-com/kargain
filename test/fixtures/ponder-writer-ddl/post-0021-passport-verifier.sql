-- Recorded from live Ponder via scripts/record-ponder-writer-ddl.sh
-- Tables the capture reader reads only (passport, verifier).
-- ref 20d02d3940596aba7d25d192aaf24faea59fddc7

CREATE TABLE __SCHEMA__.passport (
    id text NOT NULL,
    chain_id integer NOT NULL,
    entity_origin text NOT NULL,
    owner text NOT NULL,
    status text NOT NULL,
    verifier text DEFAULT ''::text NOT NULL,
    verified_at numeric(78,0) DEFAULT 0 NOT NULL,
    token_uri text DEFAULT ''::text NOT NULL,
    last_disputer text DEFAULT ''::text NOT NULL,
    dispute_reason text DEFAULT ''::text NOT NULL,
    dispute_withdrawn_at numeric(78,0) DEFAULT 0 NOT NULL,
    last_verification_reset_at numeric(78,0) DEFAULT 0 NOT NULL,
    last_metadata_change_at numeric(78,0) DEFAULT 0 NOT NULL,
    verification_reset_count integer DEFAULT 0 NOT NULL,
    had_dispute boolean DEFAULT false NOT NULL,
    last_dispute_resolved_at numeric(78,0) DEFAULT 0 NOT NULL,
    last_dispute_terminal text DEFAULT ''::text NOT NULL,
    dispute_opened_at numeric(78,0) DEFAULT 0 NOT NULL,
    dispute_deposit numeric(78,0),
    created_at numeric(78,0) NOT NULL,
    updated_at numeric(78,0) NOT NULL
);

ALTER TABLE ONLY __SCHEMA__.passport
    ADD CONSTRAINT passport_pkey PRIMARY KEY (id);

CREATE TABLE __SCHEMA__.verifier (
    id text NOT NULL,
    chain_id integer NOT NULL,
    address text NOT NULL,
    category integer DEFAULT 5 NOT NULL,
    name text DEFAULT ''::text NOT NULL,
    metadata_uri text DEFAULT ''::text NOT NULL,
    stake_asset text DEFAULT '0x0000000000000000000000000000000000000000'::text NOT NULL,
    stake_amount text DEFAULT '0'::text NOT NULL,
    verification_fee numeric(78,0) DEFAULT 0 NOT NULL,
    active boolean DEFAULT false NOT NULL,
    joined_at numeric(78,0) DEFAULT 0 NOT NULL,
    left_at numeric(78,0) DEFAULT 0 NOT NULL,
    last_metadata_change_at numeric(78,0) DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY __SCHEMA__.verifier
    ADD CONSTRAINT verifier_pkey PRIMARY KEY (id);

