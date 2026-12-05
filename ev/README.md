Discord live phase 1 acceptance, stack top #19403 head 4877f35db, 2026-12-03.
01-settings-account.png: Settings > Account shows app "Test LC Channel" and "No Discord servers are connected" (check 1 FAIL: install not made through LibreChat's flow; DB 0 discordinstalls/discordguilds; no hit on oauth/callback).
07-reject.txt: HTTP status for unsigned, bad, malformed signature and wrong app id on the public interactions URL (all 401).

2026-12-05 update (same head 4877f35db)
01-connected-servers.png: Settings > Account > Connected accounts shows "Connected Discord servers: test" with a Disconnect server button (check 1 PASS, supersedes the FAIL above).
01-db.txt: discordguilds has one active record (name test, guild 1219678746269978825, app 1571664063241658378). It is the installation record (admission.ts uses guild._id as installationId); the discordinstalls collection holds transient OAuth flow rows and is empty after completion.
02-channel-permissions.txt: bot effective permissions per channel from roles plus overwrites. Four text channels have View Channel and Send Messages (general, grab, mod-log, librechat), so check 2 was not bound.

## Check 2: bind a channel (PASS)
Agent builder > Channels > Discord, server `test`, channel ID input, Assign. The binding persisted and appears in "Channels assigned to this agent". See `02-bind.txt`, `02-bind-inspected.png`, `02-bind-assigned.png`.
