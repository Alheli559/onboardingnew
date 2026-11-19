-- 010: Notificaciones por Telegram: configuración, registro de envíos y tarea diaria (ya aplicada en Supabase).
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create table if not exists public.notificaciones_config (
  id                 smallint primary key default 1 check (id = 1),
  activo             boolean  not null default false,
  chat_id            text,
  etapas             smallint[] not null default '{15,30,60}',
  dias_aviso         smallint[] not null default '{3,1}',
  avisar_hoy         boolean  not null default true,
  avisar_vencidas    boolean  not null default true,
  vencidas_cada_dias smallint not null default 3 check (vencidas_cada_dias between 1 and 30),
  vencidas_max_dias  smallint not null default 14 check (vencidas_max_dias between 1 and 90),
  mostrar_nombres    boolean  not null default false,
  updated_at         timestamptz not null default now()
);
insert into public.notificaciones_config (id) values (1) on conflict (id) do nothing;

-- Registro de lo ya avisado (evita mensajes repetidos). Solo lo usa la función del servidor.
create table if not exists public.notificaciones_log (
  clave       text primary key,
  enviado_at  timestamptz not null default now()
);

-- Clave interna para que solo la tarea programada pueda activar la función. Nadie del frontend la lee.
create table if not exists public.notificaciones_secreto (
  id     smallint primary key default 1 check (id = 1),
  token  text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
insert into public.notificaciones_secreto (id) values (1) on conflict (id) do nothing;

alter table public.notificaciones_config  enable row level security;
alter table public.notificaciones_log     enable row level security;
alter table public.notificaciones_secreto enable row level security;

revoke all on public.notificaciones_config, public.notificaciones_log, public.notificaciones_secreto from anon, authenticated;
grant select, update on public.notificaciones_config to authenticated;

drop policy if exists notif_config_select on public.notificaciones_config;
create policy notif_config_select on public.notificaciones_config for select to authenticated using (public.is_admin());
drop policy if exists notif_config_update on public.notificaciones_config;
create policy notif_config_update on public.notificaciones_config for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- Encuestas que aún no se registran, con su fecha objetivo (fecha de ingreso + etapa) y los días que faltan.
create or replace function public.notificaciones_pendientes()
returns table (colaborador_id bigint, nombre text, area text, empresa text, etapa smallint, fecha_objetivo date, dias integer)
language sql stable security definer set search_path = '' as $$
  select c.id, c.nombre, a.nombre, e.nombre, et.etapa,
         (c.fecha_ingreso + et.etapa)::date,
         ((c.fecha_ingreso + et.etapa)::date - (now() at time zone 'America/Lima')::date)
  from public.colaboradores c
  cross join (select unnest(etapas) as etapa from public.notificaciones_config where id = 1) et
  left join public.areas a on a.id = c.area_id
  left join public.empresas e on e.id = c.empresa_id
  where c.fecha_ingreso is not null
    and not exists (select 1 from public.encuestas z where z.colaborador_id = c.id and z.etapa = et.etapa);
$$;
revoke execute on function public.notificaciones_pendientes() from public, anon, authenticated;
grant execute on function public.notificaciones_pendientes() to service_role;

-- Tarea diaria: 8:00 hora de Lima (13:00 UTC). Si la configuración está inactiva, la función no envía nada.
select cron.unschedule('notificar-onboarding') where exists (select 1 from cron.job where jobname = 'notificar-onboarding');
select cron.schedule(
  'notificar-onboarding',
  '0 13 * * *',
  $job$
    select net.http_post(
      url := 'https://kcpesnrpzjituwqxsztl.supabase.co/functions/v1/notificar-telegram',
      headers := jsonb_build_object('Content-Type', 'application/json',
                                    'x-cron-token', (select token from public.notificaciones_secreto where id = 1)),
      body := '{"action":"cron"}'::jsonb
    );
  $job$
);
