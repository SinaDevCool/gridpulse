-- Existing dedicated Neon Finder database ONLY. Not Supabase.
-- Apply each concurrent index statement separately outside a transaction, verify valid indexes
-- and storage headroom, then replace only the existing tile function in a short transaction.
-- Do not apply unqualified to production. See grid-tile-qualification.md.
-- Grid tiles must exclude the much larger registry family at the spatial index.
create index concurrently if not exists finder_features_grid_geometry_idx on finder_public.features using gist(geometry)
 where kind in ('node','line','industrial_site');
-- At z<9 the existing visibility rules always exclude grid nodes and lines below 110 kV.
create index concurrently if not exists finder_features_grid_overview_geometry_idx on finder_public.features using gist(geometry)
 where kind in ('node','line','industrial_site')
 and (kind='industrial_site' or coalesce((properties->>'max_voltage_kv')::double precision,0)>=110);

create or replace function finder_public.tile(z integer,x integer,y integer,registry boolean,g boolean,t boolean)
-- No dynamic SQL; active snapshot only; raw feature tables are not granted to the app.
returns bytea language plpgsql stable security definer set search_path='' set jit=off
 set plan_cache_mode=force_custom_plan as $$
declare tile bytea;
begin
 if z<4 or z>16 or x<0 or y<0 or x>=(1<<z) or y>=(1<<z) then raise exception 'Invalid tile'; end if;
 with bounds as (select public.st_tileenvelope(z,x,y) mercator,
   public.st_transform(public.st_tileenvelope(z,x,y),4326) geographic),
 eligible as (
   select f.kind,f.id,f.geometry,f.properties||jsonb_build_object('status',
     coalesce(os.status,case when f.kind='industrial_site' then 'unknown' else 'operational' end)) properties,
     coalesce((f.properties->>'max_voltage_kv')::double precision,0) kv
   from finder_public.features f join finder_public.active_snapshot a on a.snapshot_id=f.snapshot_id cross join bounds b
   left join finder_public.operational_status os on os.snapshot_id=f.snapshot_id and os.kind=f.kind and os.id=f.id
   where f.geometry operator(public.&&) b.geographic and public.st_intersects(f.geometry,b.geographic)
     and ((registry and f.kind in ('generation_asset','storage_asset'))
       or (not registry and f.kind in ('node','line','industrial_site')
         and (z>=9 or f.kind='industrial_site' or coalesce((f.properties->>'max_voltage_kv')::double precision,0)>=110)))
     and (f.kind<>'generation_asset' or g) and (f.kind<>'storage_asset' or t)
     and (registry or (case when f.kind='industrial_site' then z>=7
       else z>=9 or (z>=8 and coalesce((f.properties->>'max_voltage_kv')::double precision,0)>=110)
       or (z>=7 and coalesce((f.properties->>'max_voltage_kv')::double precision,0)>=220)
       or coalesce((f.properties->>'max_voltage_kv')::double precision,0)>=380 end))
 ), grid as (
   select id,kind,properties,
     public.st_transform(case when kind='industrial_site' and z<10 then public.st_centroid(geometry) else geometry end,3857) geom
   from eligible where not registry and
     (case when kind='industrial_site' then z>=7 else z>=9 or (z>=8 and kv>=110) or (z>=7 and kv>=220) or kv>=380 end)
 ), registry_cells as (
   select *,public.st_snaptogrid(public.st_transform(geometry,3857),case z
     when 4 then 192000 when 5 then 96000 when 6 then 48000 when 7 then 24000
     when 8 then 12000 when 9 then 6000 when 10 then 3000 when 11 then 1500 when 12 then 750 else 375 end) cell
   from eligible where registry and z between 8 and 13
 ), aggregates as (
   select md5(concat(z,kind,properties->>'generation_group',public.st_astext(cell))) id,kind,
     jsonb_build_object('name',concat(count(*),' registered assets'),'status','aggregate',
       'generation_group',properties->>'generation_group','asset_count',count(*),
       'known_mw_count',count(properties->>'net_capacity_mw'),
       'net_capacity_mw',sum((properties->>'net_capacity_mw')::double precision),
       'registered_mw',sum((properties->>'net_capacity_mw')::double precision),
       'storage_energy_mwh',sum((properties->>'storage_energy_mwh')::double precision)) properties,
     public.st_centroid(public.st_collect(public.st_transform(geometry,3857))) geom
   from registry_cells group by kind,properties->>'generation_group',cell
 ), exact as (
   select id,kind,properties||jsonb_build_object('asset_count',1,'known_mw_count',case when properties?'net_capacity_mw' then 1 else 0 end,
     'registered_mw',properties->'net_capacity_mw') properties,public.st_transform(geometry,3857) geom
   from eligible where registry and z>=14
 ), overview as (
   select o.id,o.kind,o.properties,o.geometry geom
   from finder_public.registry_overview o join finder_public.active_snapshot a on a.snapshot_id=o.snapshot_id
   cross join bounds b where registry and z<8 and o.zoom_level=z and o.geometry operator(public.&&) b.mercator
     and (o.kind<>'generation_asset' or g) and (o.kind<>'storage_asset' or t)
 ), display as (select * from grid union all select * from aggregates union all select * from exact union all select * from overview),
 limited as (
   select * from display order by case kind when 'node' then 1 when 'line' then 2 when 'industrial_site' then 3 else 4 end,
     (properties->>'net_capacity_mw')::double precision desc nulls last,id limit 20000
 ), mvt as (
   select d.id,d.kind,d.properties->>'name' name,d.properties->>'operator' operator,d.properties->>'status' status,
     d.properties->>'voltage_kv' voltage_kv,(d.properties->>'max_voltage_kv')::double precision max_voltage_kv,
     d.properties->>'capacity_state' capacity_state,d.properties->>'source_url' source_url,
     d.properties->>'technology' technology,d.properties->>'generation_group' generation_group,
     (d.properties->>'net_capacity_mw')::double precision net_capacity_mw,
     (d.properties->>'registered_mw')::double precision registered_mw,
     (d.properties->>'storage_energy_mwh')::double precision storage_energy_mwh,
     (d.properties->>'asset_count')::integer asset_count,(d.properties->>'known_mw_count')::integer known_mw_count,
     public.st_asmvtgeom(case when kind='line' then public.st_simplifypreservetopology(d.geom,
       case when z<7 then 500 when z<10 then 80 else 5 end) else d.geom end,b.mercator,4096,64,true) geom
   from limited d cross join bounds b
 ) select coalesce(public.st_asmvt(mvt,'power_finder',4096,'geom'),'') into tile from mvt where geom is not null;
 return tile;
end $$;
