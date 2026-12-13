import { getStore } from "@netlify/blobs";
import { timingSafeEqual } from "node:crypto";

const ZONA = "America/Mexico_City";
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^\d{2}:\d{2}$/;
const ID = /^[A-Z2-9]{10}$/;
const ESTADOS = ["confirmada", "asistio", "cancelada"];

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const falla = (codigo, status = 400) => Object.assign(new Error(codigo), { codigo, status });
const texto = (v, max) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
const aMin = (h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));

function hoy() {
  const p = {};
  new Intl.DateTimeFormat("en-CA", { timeZone: ZONA, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day}`;
}
function sumar(iso, n) { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const fechaValida = (f) => typeof f === "string" && FECHA.test(f) && sumar(f, 0) === f;

function esAdmin(clave) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real || typeof clave !== "string") return false;
  const a = Buffer.from(clave), b = Buffer.from(real);
  return a.length === b.length && timingSafeEqual(a, b);
}

const store = () => getStore({ name: "agenda", consistency: "strong" });
const vacia = () => ({ citas: {}, bloqueos: {} });
async function leer() { return (await store().get("db", { type: "json" })) ?? vacia(); }

/* Lectura-modificación-escritura con control de concurrencia (etag) */
async function mutar(fn) {
  const s = store();
  for (let i = 0; i < 6; i++) {
    const r = await s.getWithMetadata("db", { type: "json" });
    const db = r?.data ?? vacia();
    const res = fn(db);
    const w = await s.setJSON("db", db, r ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
    if (!w || w.modified !== false) return res;
  }
  throw falla("OCUPADO_SISTEMA", 503);
}

function ocupados(db) {
  const o = [];
  for (const k of Object.keys(db.bloqueos)) { const [fecha, hora] = k.split("_"); o.push({ fecha, hora, tipo: "bloqueo" }); }
  for (const c of Object.values(db.citas)) if (c.estado !== "cancelada") for (const hora of c.bloques) o.push({ fecha: c.fecha, hora, tipo: "cita" });
  return o;
}

function validarCita(c) {
  if (!c || !ID.test(c.id) || !fechaValida(c.fecha)) throw falla("DATOS");
  const h = hoy();
  if (c.fecha < h || c.fecha > sumar(h, 30)) throw falla("FECHA");
  if (!Array.isArray(c.bloques) || !c.bloques.length || c.bloques.length > 10) throw falla("DATOS");
  for (const b of c.bloques) {
    if (typeof b !== "string" || !HORA.test(b) || aMin(b) < 540 || aMin(b) >= 1200 || aMin(b) % 30) throw falla("DATOS");
  }
  if (c.bloques[0] !== c.hora) throw falla("DATOS");
  const cliente = texto(c.cliente, 60), telefono = texto(c.telefono, 18);
  if (cliente.length < 2 || telefono.replace(/\D/g, "").length < 10) throw falla("DATOS");
  return {
    id: c.id, codigo: "BF-" + c.id.slice(0, 5), cliente, telefono,
    fecha: c.fecha, hora: c.hora, bloques: c.bloques,
    servicios: (Array.isArray(c.servicios) ? c.servicios : []).slice(0, 8).map((x) => texto(x, 60)),
    estilos: (Array.isArray(c.estilos) ? c.estilos : []).slice(0, 8).map((x) => texto(x, 40)),
    total: Math.min(2000, Math.max(0, Number(c.total) || 0)),
    duracion: Math.min(300, Math.max(15, Number(c.duracion) || 30)),
    estado: "confirmada", creadoEn: Date.now()
  };
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "METODO" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ error: "JSON" }, 400); }
  const admin = esAdmin(b.clave);
  try {
    switch (b.op) {
      case "estado": {
        const db = await leer();
        const desde = fechaValida(b.desde) ? b.desde : sumar(hoy(), -1);
        const ids = Array.isArray(b.ids) ? b.ids.filter((i) => typeof i === "string").slice(0, 50) : [];
        const r = { ocupados: ocupados(db).filter((o) => o.fecha >= desde), citas: ids.map((i) => db.citas[i]).filter(Boolean) };
        if (admin) r.agenda = Object.values(db.citas).filter((c) => c.fecha >= desde);
        return json(r);
      }
      case "crear": {
        const cita = validarCita(b.cita);
        await mutar((db) => {
          if (db.citas[cita.id]) throw falla("DATOS");
          const ocup = new Set(ocupados(db).filter((o) => o.fecha === cita.fecha).map((o) => o.hora));
          if (cita.bloques.some((h) => ocup.has(h))) throw falla("OCUPADO", 409);
          db.citas[cita.id] = cita;
          const limite = sumar(hoy(), -60);   // limpieza de datos viejos
          for (const [k, c] of Object.entries(db.citas)) if (c.fecha < limite) delete db.citas[k];
          for (const k of Object.keys(db.bloqueos)) if (k.slice(0, 10) < limite) delete db.bloqueos[k];
        });
        return json({ ok: true, cita });
      }
      case "estado-cita": {
        const nuevo = b.estado;
        if (!ESTADOS.includes(nuevo) || typeof b.id !== "string") throw falla("DATOS");
        if (!admin && nuevo !== "cancelada") throw falla("PROHIBIDO", 403);
        await mutar((db) => {
          const c = db.citas[b.id];
          if (!c) throw falla("NO_EXISTE", 404);
          c.estado = nuevo;
        });
        return json({ ok: true });
      }
      case "login": {
        if (admin) return json({ ok: true });
        await new Promise((r) => setTimeout(r, 700));
        throw falla("NO_ADMIN", 401);
      }
      case "bloquear":
      case "liberar": {
        if (!admin) throw falla("NO_ADMIN", 401);
        if (!fechaValida(b.fecha) || !Array.isArray(b.horas) || b.horas.length > 40 || !b.horas.every((h) => typeof h === "string" && HORA.test(h))) throw falla("DATOS");
        await mutar((db) => {
          for (const h of b.horas) {
            if (b.op === "bloquear") db.bloqueos[`${b.fecha}_${h}`] = 1; else delete db.bloqueos[`${b.fecha}_${h}`];
          }
        });
        return json({ ok: true });
      }
      default: throw falla("OP");
    }
  } catch (e) {
    if (e.codigo) return json({ error: e.codigo }, e.status);
    console.error(e);
    return json({ error: "ERROR" }, 500);
  }
};

export const config = { path: "/api/agenda" };
