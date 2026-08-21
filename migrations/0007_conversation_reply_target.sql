-- T5.4: a WeChat group reply needs both its group_id (external_id) and the
-- paired bot/user identity for to_user_id.  Persist the latter beside the
-- context token so an outbound retry uses the same authoritative reply state.
ALTER TABLE conversations ADD COLUMN reply_to_user_id TEXT;

-- Existing direct conversations already have the only valid reply target:
-- before this column existed their external_id was (and remains) to_user_id.
-- A group external_id is group_id, so it cannot be guessed safely and stays
-- NULL until its next observed inbound message supplies to_user_id.
UPDATE conversations
SET reply_to_user_id = external_id
WHERE type = 'direct';
