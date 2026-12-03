-- migrations/0012_merge_contact_threads.sql
-- Unification Messagerie Support : 1 conversation continue unique par utilisateur / adresse e-mail.
-- 1) Rattache les éventuels fils visiteur au compte utilisateur de même e-mail.
-- 2) Fusionne les fils doublons d'un même participant dans le fil le plus récemment actif (préserve son public_token).
-- 3) Ajoute un index sur LOWER(sender_email) pour la recherche instantanée du fil canonique.

UPDATE contact_threads
SET user_id = (
  SELECT u.id FROM users u WHERE LOWER(u.email) = LOWER(contact_threads.sender_email) LIMIT 1
)
WHERE user_id IS NULL
  AND EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER(contact_threads.sender_email));

UPDATE contact_messages
SET thread_id = (
  SELECT k.id
  FROM contact_threads src
  JOIN contact_threads k
    ON COALESCE(NULLIF(TRIM(k.user_id), ''), 'email:' || LOWER(TRIM(k.sender_email)))
     = COALESCE(NULLIF(TRIM(src.user_id), ''), 'email:' || LOWER(TRIM(src.sender_email)))
  WHERE src.id = contact_messages.thread_id
  ORDER BY k.last_message_at DESC, k.created_at DESC, k.id DESC
  LIMIT 1
)
WHERE thread_id IN (
  SELECT t.id
  FROM contact_threads t
  WHERE t.id <> (
    SELECT k.id
    FROM contact_threads k
    WHERE COALESCE(NULLIF(TRIM(k.user_id), ''), 'email:' || LOWER(TRIM(k.sender_email)))
        = COALESCE(NULLIF(TRIM(t.user_id), ''), 'email:' || LOWER(TRIM(t.sender_email)))
    ORDER BY k.last_message_at DESC, k.created_at DESC, k.id DESC
    LIMIT 1
  )
);

UPDATE contact_threads
SET created_at = COALESCE(
  (
    SELECT MIN(o.created_at)
    FROM contact_threads o
    WHERE COALESCE(NULLIF(TRIM(o.user_id), ''), 'email:' || LOWER(TRIM(o.sender_email)))
        = COALESCE(NULLIF(TRIM(contact_threads.user_id), ''), 'email:' || LOWER(TRIM(contact_threads.sender_email)))
  ),
  created_at
),
unread_by_user = COALESCE(
  (
    SELECT MAX(o.unread_by_user)
    FROM contact_threads o
    WHERE COALESCE(NULLIF(TRIM(o.user_id), ''), 'email:' || LOWER(TRIM(o.sender_email)))
        = COALESCE(NULLIF(TRIM(contact_threads.user_id), ''), 'email:' || LOWER(TRIM(contact_threads.sender_email)))
  ),
  unread_by_user
);

DELETE FROM contact_threads
WHERE id <> (
  SELECT k.id
  FROM contact_threads k
  WHERE COALESCE(NULLIF(TRIM(k.user_id), ''), 'email:' || LOWER(TRIM(k.sender_email)))
      = COALESCE(NULLIF(TRIM(contact_threads.user_id), ''), 'email:' || LOWER(TRIM(contact_threads.sender_email)))
  ORDER BY k.last_message_at DESC, k.created_at DESC, k.id DESC
  LIMIT 1
);

CREATE INDEX IF NOT EXISTS idx_contact_threads_email_lower
  ON contact_threads(LOWER(sender_email));
