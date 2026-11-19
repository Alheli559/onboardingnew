// supabase/functions/notificar-telegram/index.ts
//
// Notificaciones de Onboarding por Telegram.
//   - action "cron"      : la tarea diaria de Supabase (pg_cron). Se autentica con la cabecera x-cron-token.
//   - action "chats"     : (Admin) lista los chats que le han escrito al bot, para obtener el chat_id.
//   - action "probar"    : (Admin) envía un mensaje de prueba al chat configurado.
//   - action "simular"   : (Admin) muestra qué se enviaría hoy, sin enviar nada ni registrar.
//   - action "ejecutar"  : (Admin) corre el aviso ahora mismo.
//
// El token del bot vive solo como secreto TELEGRAM_BOT_TOKEN de esta función. Nunca se devuelve ni se registra.
// Verify JWT está desactivado porque la tarea programada no trae sesión de usuario: la autenticación se hace aquí.

import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGIN = Deno.env.get("ALLOWED_ORIGIN") ?? "*";
const cors = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const MESES = ["ene.", "feb.", "mar.", "abr.", "may.", "jun.", "jul.", "ago.", "set.", "oct.", "nov.", "dic."];
const fmt = (iso: string) => {
  const [y, m, d] = iso.split("-");
  return `${Number(d)} ${MESES[Number(m) - 1]}`;
};
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const iniciales = (n: string) =>
  n.trim().split(/\s+/).map((w) => w[0]?.toUpperCase()).filter(Boolean).slice(0, 3).join(".") + ".";
const iguales = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
};

async function telegram(token: string, metodo: string, cuerpo: Record<string, unknown>) {
  let r: Response;
  try {
    r = await fetch(`https://api.telegram.org/bot${token}/${metodo}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cuerpo),
    });
  } catch {
    throw new Error("No se pudo conectar con Telegram");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.description ?? `Telegram respondió ${r.status}`);
  return j.result;
}

type Fila = { colaborador_id: number; nombre: string; area: string | null; empresa: string | null; etapa: number; fecha_objetivo: string; dias: number };
type Cfg = {
  activo: boolean; chat_id: string | null; etapas: number[]; dias_aviso: number[]; avisar_hoy: boolean;
  avisar_vencidas: boolean; vencidas_cada_dias: number; vencidas_max_dias: number; mostrar_nombres: boolean;
};

// Decide qué avisar hoy. Cada aviso tiene una clave única para no repetirlo.
function seleccionar(filas: Fila[], cfg: Cfg) {
  const prox: { f: Fila; clave: string }[] = [];
  const hoy: { f: Fila; clave: string }[] = [];
  const venc: { f: Fila; clave: string }[] = [];
  for (const f of filas) {
    const base = `${f.colaborador_id}:${f.etapa}`;
    if (f.dias > 0 && cfg.dias_aviso.includes(f.dias)) prox.push({ f, clave: `aviso:${base}:${f.dias}` });
    else if (f.dias === 0 && cfg.avisar_hoy) hoy.push({ f, clave: `hoy:${base}` });
    else if (f.dias < 0 && cfg.avisar_vencidas) {
      const atraso = -f.dias;
      if (atraso <= cfg.vencidas_max_dias && (atraso - 1) % cfg.vencidas_cada_dias === 0) venc.push({ f, clave: `venc:${base}:${atraso}` });
    }
  }
  prox.sort((a, b) => a.f.dias - b.f.dias);
  venc.sort((a, b) => a.f.dias - b.f.dias);
  return { prox, hoy, venc };
}

function construir(sel: ReturnType<typeof seleccionar>, cfg: Cfg): string[] {
  const nombre = (f: Fila) => esc(cfg.mostrar_nombres ? f.nombre : iniciales(f.nombre));
  const linea = (f: Fila, detalle: string) => `• ${nombre(f)} · ${esc(f.empresa ?? "—")} · ${esc(f.area ?? "—")} · <b>Día ${f.etapa}</b> — ${detalle}`;
  const bloques: string[][] = [];
  if (sel.prox.length) {
    bloques.push(["📅 <b>Próximas encuestas</b>", ...sel.prox.map(({ f }) =>
      linea(f, `en ${f.dias} ${f.dias === 1 ? "día" : "días"} (${fmt(f.fecha_objetivo)})`))]);
  }
  if (sel.hoy.length) {
    bloques.push(["⏰ <b>Toca hoy</b>", ...sel.hoy.map(({ f }) => linea(f, "vence hoy"))]);
  }
  if (sel.venc.length) {
    bloques.push(["🔴 <b>Vencidas</b>", ...sel.venc.map(({ f }) =>
      linea(f, `${-f.dias} ${-f.dias === 1 ? "día" : "días"} de atraso (era el ${fmt(f.fecha_objetivo)})`))]);
  }
  if (!bloques.length) return [];
  const titulo = "🔔 <b>Onboarding · Encuestas pendientes</b>";
  const mensajes: string[] = [];
  let actual = titulo;
  for (const bloque of bloques) {
    for (const l of bloque) {
      if (actual.length + l.length + 2 > 3500) { mensajes.push(actual); actual = titulo + " (continuación)"; }
      actual += (l.startsWith("📅") || l.startsWith("⏰") || l.startsWith("🔴") ? "\n\n" : "\n") + l;
    }
  }
  mensajes.push(actual);
  return mensajes;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "Método no permitido" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const botToken = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* cuerpo vacío */ }
  const action = String(body.action ?? "");

  // ---- Autenticación: tarea programada (x-cron-token) o Admin con sesión
  const cronTok = req.headers.get("x-cron-token");
  let esCron = false;
  if (cronTok) {
    const { data } = await admin.from("notificaciones_secreto").select("token").eq("id", 1).maybeSingle();
    if (!data || !iguales(String(data.token), cronTok)) return json(401, { error: "No autorizado" });
    esCron = true;
  } else {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json(401, { error: "No autenticado" });
    const caller = createClient(url, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: u, error: ue } = await caller.auth.getUser();
    if (ue || !u?.user) return json(401, { error: "Sesión inválida" });
    const { data: esAdmin } = await caller.rpc("is_admin");
    if (esAdmin !== true) return json(403, { error: "Solo un Admin puede realizar esta acción" });
  }
  if (esCron && !["cron", "chats", "probar", "simular", "ejemplo"].includes(action)) return json(400, { error: "Acción no permitida con la clave interna" });

  if (!botToken) return json(500, { error: "Falta el secreto TELEGRAM_BOT_TOKEN en la función" });

  try {
    if (action === "chats") {
      const ups = await telegram(botToken, "getUpdates", { limit: 100 }) as Record<string, any>[];
      const mapa = new Map<string, unknown>();
      for (const u of ups) {
        const m = u.message ?? u.edited_message ?? u.channel_post ?? u.my_chat_member;
        const c = m?.chat;
        if (c) mapa.set(String(c.id), { chat_id: String(c.id), tipo: c.type, nombre: c.title ?? [c.first_name, c.last_name].filter(Boolean).join(" ") ?? c.username ?? "" });
      }
      return json(200, { chats: Array.from(mapa.values()) });
    }

    const { data: cfgRow } = await admin.from("notificaciones_config").select("*").eq("id", 1).maybeSingle();
    if (!cfgRow) return json(500, { error: "No existe la configuración de notificaciones" });
    const cfg = cfgRow as Cfg;

    if (action === "probar") {
      if (!cfg.chat_id) return json(400, { error: "Aún no hay un chat_id configurado" });
      await telegram(botToken, "sendMessage", { chat_id: cfg.chat_id, parse_mode: "HTML", text: "✅ <b>Prueba de notificaciones</b>\nEl bot de Onboarding está conectado correctamente." });
      return json(200, { enviado: true });
    }

    if (action === "ejemplo") {
      if (!cfg.chat_id) return json(400, { error: "Aún no hay un chat_id configurado" });
      // Mensaje de muestra con datos inventados: no lee la base ni registra nada.
      const lima = new Date(Date.now() - 5 * 3600000);
      const dia = (n: number) => new Date(lima.getTime() + n * 86400000).toISOString().slice(0, 10);
      const f = (id: number, nombre: string, area: string, etapa: number, dias: number): Fila =>
        ({ colaborador_id: id, nombre, area, empresa: ["Friopacking", "Frioteam", "Coldtainer", "Hermética"][id - 1], etapa, fecha_objetivo: dia(dias), dias });
      const muestra = {
        prox: [
          { f: f(1, "ANA LUCIA PEREZ RAMOS", "Logística", 15, 3), clave: "" },
          { f: f(2, "JUAN CARLOS TORRES DIAZ", "Comercial", 60, 1), clave: "" },
        ],
        hoy: [{ f: f(3, "MARIA ELENA SOTO VEGA", "SSOMA", 30, 0), clave: "" }],
        venc: [{ f: f(4, "PEDRO LUIS GOMEZ RIOS", "Contabilidad", 30, -4), clave: "" }],
      };
      const msgs = construir(muestra, cfg);
      msgs[0] = "🧪 <b>EJEMPLO</b> · así se verán los avisos (datos de muestra)\n\n" + msgs[0];
      for (const t of msgs) await telegram(botToken, "sendMessage", { chat_id: cfg.chat_id, parse_mode: "HTML", text: t, disable_web_page_preview: true });
      return json(200, { enviado: true });
    }

    if (action === "cron" || action === "ejecutar" || action === "simular") {
      const simular = action === "simular";
      if (!simular && (!cfg.activo || !cfg.chat_id)) return json(200, { omitido: "Notificaciones inactivas o sin chat_id" });

      const { data: filas, error: fe } = await admin.rpc("notificaciones_pendientes");
      if (fe) return json(500, { error: "No se pudieron leer las encuestas pendientes" });
      const sel = seleccionar((filas ?? []) as Fila[], cfg);

      // Quitar lo que ya se avisó
      const claves = [...sel.prox, ...sel.hoy, ...sel.venc].map((x) => x.clave);
      let ya = new Set<string>();
      if (claves.length && !simular) {
        const { data: log } = await admin.from("notificaciones_log").select("clave").in("clave", claves);
        ya = new Set((log ?? []).map((l: { clave: string }) => l.clave));
      }
      const nuevo = {
        prox: sel.prox.filter((x) => !ya.has(x.clave)),
        hoy: sel.hoy.filter((x) => !ya.has(x.clave)),
        venc: sel.venc.filter((x) => !ya.has(x.clave)),
      };
      const mensajes = construir(nuevo, cfg);
      const total = nuevo.prox.length + nuevo.hoy.length + nuevo.venc.length;
      if (simular) return json(200, { simulacion: true, total, mensajes });
      if (!mensajes.length) return json(200, { enviados: 0 });

      for (const texto of mensajes) {
        await telegram(botToken, "sendMessage", { chat_id: cfg.chat_id, parse_mode: "HTML", text: texto, disable_web_page_preview: true });
      }
      const nuevas = [...nuevo.prox, ...nuevo.hoy, ...nuevo.venc].map((x) => ({ clave: x.clave }));
      await admin.from("notificaciones_log").upsert(nuevas, { onConflict: "clave", ignoreDuplicates: true });
      await admin.from("notificaciones_log").delete().lt("enviado_at", new Date(Date.now() - 120 * 86400000).toISOString());
      return json(200, { enviados: total, mensajes: mensajes.length });
    }

    return json(400, { error: "Acción no soportada" });
  } catch (e) {
    console.error("notificar-telegram:", e instanceof Error ? e.message : "error desconocido");
    return json(500, { error: e instanceof Error ? e.message : "Error interno" });
  }
});
