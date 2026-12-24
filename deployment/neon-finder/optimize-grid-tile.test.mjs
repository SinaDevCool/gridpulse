import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const schema = read("./schema.sql");
const migration = read("./optimize-grid-tile.sql");
const tileFunction = (sql) =>
  sql.slice(sql.indexOf("create or replace function finder_public.tile(")).split("end $$;")[0];

test("existing-db migration and fresh schema install the same tile function", () => {
  assert.equal(tileFunction(migration), tileFunction(schema));
  for (const index of [
    "finder_features_grid_geometry_idx",
    "finder_features_grid_overview_geometry_idx",
  ]) {
    const statement = migration.match(new RegExp(`create index concurrently if not exists ${index}[\\s\\S]*?;`))[0];
    assert.ok(schema.includes(statement.replace("create index concurrently", "create index")));
  }
  assert.match(tileFunction(migration), /stable security definer set search_path='' set jit=off/);
  assert.match(tileFunction(migration), /set plan_cache_mode=force_custom_plan/);
  assert.match(tileFunction(migration), /limit 20000/);
});

test("low-zoom partial-index predicate cannot exclude previously visible grid features", () => {
  for (let z = 4; z <= 16; z++) {
    for (const kind of ["node", "line", "industrial_site", "generation_asset", "storage_asset"]) {
      for (const kv of [null, 0, 109.9, 110, 110.1, 219.9, 220, 379.9, 380, 750]) {
        for (const registry of [true, false]) {
          const registryKind = ["generation_asset", "storage_asset"].includes(kind);
          const gridKind = ["node", "line", "industrial_site"].includes(kind);
          const visible = registry || (kind === "industrial_site" ? z >= 7 :
            z >= 9 || (z >= 8 && (kv ?? 0) >= 110) || (z >= 7 && (kv ?? 0) >= 220) || (kv ?? 0) >= 380);
          const before = (registry ? registryKind : gridKind) && visible;
          const after = ((registry && registryKind) ||
            (!registry && gridKind && (z >= 9 || kind === "industrial_site" || (kv ?? 0) >= 110))) && visible;
          assert.equal(after, before, JSON.stringify({ kind, z, kv, registry }));
        }
      }
    }
  }
});

test("rollback restores original body and settings, retaining identical reader signature", () => {
  const rollback = read("./rollback-grid-tile.sql");
  const body = sql => sql.slice(sql.indexOf("declare tile bytea;"), sql.indexOf("return tile;") + "return tile;".length);
  const oldPredicate = "and (case when registry then f.kind in ('generation_asset','storage_asset')\n       else f.kind in ('node','line','industrial_site') end)";
  const newPredicate = "and ((registry and f.kind in ('generation_asset','storage_asset'))\n       or (not registry and f.kind in ('node','line','industrial_site')\n         and (z>=9 or f.kind='industrial_site' or coalesce((f.properties->>'max_voltage_kv')::double precision,0)>=110)))";
  assert.equal(body(migration).replace(newPredicate, oldPredicate), body(rollback));
  assert.match(rollback,/STABLE SECURITY DEFINER\s+SET search_path TO ''\s+SET jit TO 'off'/);
  assert.doesNotMatch(rollback,/plan_cache_mode/);
  assert.doesNotMatch(rollback,/DROP INDEX/i);
});
