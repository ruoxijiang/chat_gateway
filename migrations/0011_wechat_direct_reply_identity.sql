-- T5.3/T5.4 correction: recorded iLink direct inbound messages use
-- `to_user_id` for the paired bot identity. The sender (`from_user_id`) is
-- both the direct conversation identity and the only safe sendmessage target.
--
-- A legacy direct row with one observed participant can be repaired without
-- moving any messages: its participant is necessarily its sole reply target.
-- Do not guess for zero- or multi-participant rows. Preserve that history but
-- clear its reply context so it fails closed until a new inbound observation
-- creates a correctly-keyed direct conversation for the sender.
UPDATE conversations AS legacy
SET external_id = json_extract(legacy.participants, '$[0]'),
    reply_to_user_id = json_extract(legacy.participants, '$[0]')
WHERE legacy.type = 'direct'
  AND CASE
    -- CASE is intentionally used instead of a chain of AND predicates:
    -- SQLite may evaluate optimizer-reordered predicates, whereas CASE keeps
    -- JSON functions away from a malformed historical participants value.
    WHEN json_valid(legacy.participants)
      AND json_type(legacy.participants) = 'array'
      AND json_array_length(legacy.participants) = 1
      AND json_type(legacy.participants, '$[0]') = 'text'
    THEN NOT EXISTS (
      SELECT 1
      FROM conversations AS target
      WHERE target.client_id = legacy.client_id
        AND target.external_id = json_extract(legacy.participants, '$[0]')
        AND target.id <> legacy.id
    )
    ELSE 0
  END;

UPDATE conversations
SET reply_to_user_id = NULL,
    context_token = NULL
WHERE type = 'direct'
  AND CASE
    WHEN json_valid(participants)
      AND json_type(participants) = 'array'
      AND json_array_length(participants) = 1
      AND json_type(participants, '$[0]') = 'text'
    THEN EXISTS (
      SELECT 1
      FROM conversations AS target
      WHERE target.client_id = conversations.client_id
        AND target.external_id = json_extract(conversations.participants, '$[0]')
        AND target.id <> conversations.id
    )
    ELSE 1
  END;
