ALTER TABLE vote_ballots
    ADD COLUMN IF NOT EXISTS participant_id BIGINT REFERENCES participants(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS vote_ballots_participant_unique
    ON vote_ballots (participant_id);
