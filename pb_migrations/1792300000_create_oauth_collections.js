/// <reference path="../pb_data/types.d.ts" />
// OAuth storage for AI assistants connecting over MCP (src/lib/oauth.server.ts):
// - oauth_clients: apps registered via dynamic client registration
// - oauth_grants: approved connections, holding SHA-256 hashes of the current
//   access/refresh tokens (never the tokens themselves)
// Superuser-only like every other collection (null rules); pb_schema.json
// carries the same definitions for the boot-time schema import.
migrate((app) => {
  try { app.findCollectionByNameOrId("yieldoauthcl01"); } catch (_) {
    app.save(new Collection({
      "id": "yieldoauthcl01",
      "name": "oauth_clients",
      "type": "base",
      "system": false,
      "fields": [
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oac_name",
          "max": 200,
          "min": 0,
          "name": "client_name",
          "pattern": "",
          "presentable": true,
          "primaryKey": false,
          "required": true,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "fld_oac_redir",
          "maxSize": 0,
          "name": "redirect_uris",
          "presentable": false,
          "required": true,
          "system": false,
          "type": "json"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oac_secret",
          "max": 0,
          "min": 0,
          "name": "secret_hash",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "fld_oac_created",
          "name": "created",
          "onCreate": true,
          "onUpdate": false,
          "presentable": false,
          "system": false,
          "type": "autodate"
        },
        {
          "hidden": false,
          "id": "fld_oac_updated",
          "name": "updated",
          "onCreate": true,
          "onUpdate": true,
          "presentable": false,
          "system": false,
          "type": "autodate"
        }
      ],
      "indexes": [],
      "listRule": null,
      "viewRule": null,
      "createRule": null,
      "updateRule": null,
      "deleteRule": null
    }));
  }

  try { app.findCollectionByNameOrId("yieldoauthgr01"); } catch (_) {
    app.save(new Collection({
      "id": "yieldoauthgr01",
      "name": "oauth_grants",
      "type": "base",
      "system": false,
      "fields": [
        {
          "cascadeDelete": true,
          "collectionId": "yieldoauthcl01",
          "hidden": false,
          "id": "fld_oag_client",
          "maxSelect": 1,
          "minSelect": 0,
          "name": "client",
          "presentable": false,
          "required": true,
          "system": false,
          "type": "relation"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oag_scope",
          "max": 0,
          "min": 0,
          "name": "scope",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oag_resource",
          "max": 0,
          "min": 0,
          "name": "resource",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oag_access",
          "max": 0,
          "min": 0,
          "name": "access_hash",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": true,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "fld_oag_access_exp",
          "max": null,
          "min": 0,
          "name": "access_expires_at",
          "onlyInt": true,
          "presentable": false,
          "required": false,
          "system": false,
          "type": "number"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "fld_oag_refresh",
          "max": 0,
          "min": 0,
          "name": "refresh_hash",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": true,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "fld_oag_refresh_exp",
          "max": null,
          "min": 0,
          "name": "refresh_expires_at",
          "onlyInt": true,
          "presentable": false,
          "required": false,
          "system": false,
          "type": "number"
        },
        {
          "hidden": false,
          "id": "fld_oag_used",
          "max": null,
          "min": 0,
          "name": "last_used_at",
          "onlyInt": true,
          "presentable": false,
          "required": false,
          "system": false,
          "type": "number"
        },
        {
          "hidden": false,
          "id": "fld_oag_created",
          "name": "created",
          "onCreate": true,
          "onUpdate": false,
          "presentable": false,
          "system": false,
          "type": "autodate"
        },
        {
          "hidden": false,
          "id": "fld_oag_updated",
          "name": "updated",
          "onCreate": true,
          "onUpdate": true,
          "presentable": false,
          "system": false,
          "type": "autodate"
        }
      ],
      "indexes": [
        "CREATE UNIQUE INDEX idx_oauth_grants_access ON oauth_grants (access_hash)",
        "CREATE UNIQUE INDEX idx_oauth_grants_refresh ON oauth_grants (refresh_hash)"
      ],
      "listRule": null,
      "viewRule": null,
      "createRule": null,
      "updateRule": null,
      "deleteRule": null
    }));
  }
}, (app) => {
  for (const id of ["yieldoauthgr01", "yieldoauthcl01"]) {
    try { app.delete(app.findCollectionByNameOrId(id)); } catch (_) {}
  }
});
