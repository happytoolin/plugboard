-- A small copy of executor's ~/.executor/data.db: the two tables `plug import` reads, with the
-- column layout of executor's own schema. The tests build a database from this file. Executor
-- stores `config` as a blob, so most rows here do too (CAST … AS BLOB); chrome_devtools keeps text.
CREATE TABLE "integration" ("slug" text NOT NULL, "plugin_id" text NOT NULL, "name" text, "description" text, "config" text, "config_revised_at" blob, "can_remove" integer NOT NULL DEFAULT 1, "can_refresh" integer NOT NULL DEFAULT 0, "created_at" integer NOT NULL, "updated_at" integer NOT NULL, "row_id" text PRIMARY KEY NOT NULL, "tenant" text NOT NULL, "health_check" text);
CREATE TABLE "connection" ("integration" text NOT NULL, "name" text NOT NULL, "template" text NOT NULL, "provider" text NOT NULL, "item_ids" text NOT NULL, "identity_label" text, "description" text, "tools_synced_at" blob, "oauth_client" text, "oauth_client_owner" text, "refresh_item_id" text, "expires_at" blob, "oauth_scope" text, "oauth_token_url" text, "provider_state" text, "created_at" integer NOT NULL, "updated_at" integer NOT NULL, "row_id" text PRIMARY KEY NOT NULL, "tenant" text NOT NULL, "owner" text NOT NULL, "subject" text NOT NULL, identity_override TEXT, "credential_write" text, "last_health" text);

-- OAuth, two accounts: two servers on one URL, each signing in on its own.
INSERT INTO integration VALUES ('datadog', 'mcp', 'datadog', 'Datadog MCP server core toolset', CAST('{"transport":"remote","endpoint":"https://mcp.us5.datadoghq.com/api/unstable/mcp-server/mcp","remoteTransport":"streamable-http","queryParams":{"toolsets":"core"},"authenticationTemplate":[{"slug":"oauth2","kind":"oauth2"}]}' AS BLOB), NULL, 1, 0, 1, 1, 'i1', 't', NULL);
INSERT INTO connection VALUES ('datadog', 'default', 'oauth2', 'file', '[]', 'Staging', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, 1, 'c1', 't', 'org', '', NULL, NULL, NULL);
INSERT INTO connection VALUES ('datadog', 'prod', 'oauth2', 'file', '[]', 'Prod', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 2, 2, 'c2', 't', 'org', '', NULL, NULL, NULL);

-- An API key in a header, two accounts named after the integration.
INSERT INTO integration VALUES ('laminar', 'mcp', 'laminar', 'Laminar MCP server', CAST('{"transport":"remote","endpoint":"https://api.lmnr.ai/v1/mcp","remoteTransport":"streamable-http","authenticationTemplate":[{"slug":"bearer","kind":"apikey","label":"Laminar Project API Key","placements":[{"carrier":"header","name":"Authorization","prefix":"Bearer ","variable":"api_key"}]}]}' AS BLOB), NULL, 1, 0, 2, 2, 'i2', 't', NULL);
INSERT INTO connection VALUES ('laminar', 'laminarDev', 'bearer', 'file', '[]', 'Laminar Dev', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 3, 3, 'c3', 't', 'org', '', NULL, NULL, NULL);
INSERT INTO connection VALUES ('laminar', 'laminarProd', 'bearer', 'file', '[]', 'Laminar Prod', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 4, 4, 'c4', 't', 'org', '', NULL, NULL, NULL);

-- A local command with no sign-in.
INSERT INTO integration VALUES ('chrome_devtools', 'mcp', 'Chrome DevTools', 'Chrome DevTools', '{"transport":"stdio","command":"npx","args":["-y","chrome-devtools-mcp@latest"],"authenticationTemplate":[{"slug":"none","kind":"none"}]}', NULL, 1, 0, 3, 3, 'i3', 't', NULL);
INSERT INTO connection VALUES ('chrome_devtools', 'default', 'none', 'file', '[]', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 5, 5, 'c5', 't', 'org', '', NULL, NULL, NULL);
