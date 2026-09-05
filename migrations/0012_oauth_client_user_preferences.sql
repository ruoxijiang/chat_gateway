-- T15.2: a gateway user's optional display name for an OAuth/MCP client is
-- private to that user. It is deliberately not oauth_clients.name, which is
-- client-reported provider metadata shared by every user of that OAuth client.
CREATE TABLE oauth_client_user_preferences (
  user_id         TEXT NOT NULL REFERENCES users(id),
  oauth_client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  display_name    TEXT NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (user_id, oauth_client_id)
);
