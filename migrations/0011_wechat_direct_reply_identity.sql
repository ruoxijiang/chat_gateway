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
  AND EXISTS (
    SELECT 1 FROM clients
    WHERE clients.id = legacy.client_id AND clients.platform = 'wechat'
  )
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
    AND NOT EXISTS (
      -- Two legacy rows can independently claim the same one participant
      -- (for example after a paired-bot identity changed). Neither can be
      -- safely selected as the sender's authoritative history, and updating
      -- both would violate UNIQUE(client_id, external_id).
      SELECT 1
      FROM conversations AS peer
      WHERE peer.client_id = legacy.client_id
        AND peer.type = 'direct'
        AND peer.id <> legacy.id
        AND CASE
          WHEN json_valid(peer.participants)
            AND json_type(peer.participants) = 'array'
            AND json_array_length(peer.participants) = 1
            AND json_type(peer.participants, '$[0]') = 'text'
          THEN peer.external_id <> json_extract(peer.participants, '$[0]')
            AND json_extract(peer.participants, '$[0]') = json_extract(legacy.participants, '$[0]')
          ELSE 0
        END
    )
    ELSE 0
  END;

UPDATE conversations
SET reply_to_user_id = NULL,
    context_token = NULL
WHERE type = 'direct'
  AND EXISTS (
    SELECT 1 FROM clients
    WHERE clients.id = conversations.client_id AND clients.platform = 'wechat'
  )
  AND CASE
    WHEN json_valid(participants)
      AND json_type(participants) = 'array'
      AND json_array_length(participants) = 1
      AND json_type(participants, '$[0]') = 'text'
    THEN CASE
      -- A row already keyed to its sole participant is a correct direct
      -- conversation, even if an older ambiguous legacy row also claims the
      -- participant. Preserve the correct row and clear only the legacy one.
      WHEN external_id <> json_extract(participants, '$[0]')
      THEN EXISTS (
        SELECT 1
        FROM conversations AS target
        WHERE target.client_id = conversations.client_id
          AND target.external_id = json_extract(conversations.participants, '$[0]')
          AND target.id <> conversations.id
      )
      OR EXISTS (
        SELECT 1
        FROM conversations AS peer
        WHERE peer.client_id = conversations.client_id
          AND peer.type = 'direct'
          AND peer.id <> conversations.id
          AND CASE
            WHEN json_valid(peer.participants)
              AND json_type(peer.participants) = 'array'
              AND json_array_length(peer.participants) = 1
              AND json_type(peer.participants, '$[0]') = 'text'
            THEN peer.external_id <> json_extract(peer.participants, '$[0]')
              AND json_extract(peer.participants, '$[0]') = json_extract(conversations.participants, '$[0]')
            ELSE 0
          END
      )
      ELSE 0
    END
    ELSE 1
  END;
