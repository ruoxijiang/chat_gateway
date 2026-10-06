# Matrix stage pilot operations

This directory is the non-secret deployment source for the disposable Matrix
pilot described in `docs/wechat-replace/pilot-plan.md`. The active copy is at
`/opt/matrix-stage` on the VPS reached by `ssh matrix_server`. Its database
password, Synapse signing key, homeserver configuration, and database/media
data must stay on that VPS or in encrypted backups, never in Git.

The deployed public URLs are:

- Desktop-oriented Element Web: <https://chat-stage.gtkrab.net/>
- Mobile-friendly FluffyChat Web: <https://fluffy-stage.gtkrab.net/>
- Matrix client API: <https://matrix-stage.gtkrab.net/>

The Compose services run PostgreSQL 16.15, Synapse v1.161.0, Element Web
v1.12.30, and FluffyChat Web v2.10.0 (pinned to the upstream image digest).
Both web clients use the same Synapse accounts and rooms but have independent
browser storage and device identities;
signing in to FluffyChat adds a device that should be verified and included in
encrypted-history recovery testing. Caddy terminates HTTPS on the host. Only
TCP 443 needs to be open to the public for this pilot; SSH should remain
restricted to administrators.

## Account provisioning

Public registration is disabled. An operator with SSH access can create one
account at a time, choosing the username, password, and admin flag at the
interactive prompts:

```sh
ssh -t matrix_server 'sudo docker compose --project-directory /opt/matrix-stage -f /opt/matrix-stage/compose.yaml exec synapse register_new_matrix_user http://localhost:8008 -c /data/homeserver.yaml'
```

Create one administrator and one ordinary pilot user. Do not paste passwords
into a chat, command argument, or shell history. Matrix IDs will have the form
`@username:matrix-stage.gtkrab.net`. Each user should set up Element's secure
backup/recovery key and retain it separately from the account password.

## Health and troubleshooting

```sh
ssh matrix_server 'sudo docker compose --project-directory /opt/matrix-stage -f /opt/matrix-stage/compose.yaml ps'
curl -fsS https://matrix-stage.gtkrab.net/_matrix/client/versions
curl -fsS https://chat-stage.gtkrab.net/config.json
curl -fsS https://fluffy-stage.gtkrab.net/config.json
```

Synapse and PostgreSQL are intentionally not reachable directly from the
Internet. Caddy's active file is `/etc/caddy/Caddyfile`; the pre-pilot default
was saved as `/etc/caddy/Caddyfile.before-matrix-stage`. Logs are available via
`journalctl -u caddy` and `docker compose ... logs`, but can contain account
identifiers and IP addresses; handle them as sensitive.

## Changes, backups, and rollback

Keep the three DNS names on separate origins. Validate a changed Caddyfile with
`caddy validate` before reloading. Change pinned image tags deliberately and
take a recoverable backup before upgrades. The minimum consistent backup set
is PostgreSQL plus `/opt/matrix-stage/synapse-data` (including the signing key
and media) and the VPS-local secrets. An independent, encrypted offsite backup
and restore drill are still required before this is more than a pilot. A
Lightsail snapshot alone is not evidence that a live database restore works.

To roll back only FluffyChat, first restore
`/etc/caddy/Caddyfile.before-fluffychat` and reload Caddy, then stop the
`fluffychat` Compose service. The previous Compose definition is saved as
`/opt/matrix-stage/compose.yaml.before-fluffychat`. Neither action touches
Synapse, PostgreSQL, Element, or Matrix account data.

To stop the pilot without deleting data, run `sudo docker compose
--project-directory /opt/matrix-stage -f /opt/matrix-stage/compose.yaml down`
on the VPS, and replace `/etc/caddy/Caddyfile` with the saved pre-pilot file
before reloading Caddy. Do **not** use `down -v`: it deletes PostgreSQL data.
Removing DNS or repointing a Matrix `server_name` is not a reversible user-data
migration; treat this hostname as disposable only while pilot data is
disposable.
