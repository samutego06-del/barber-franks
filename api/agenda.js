import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();
const KEY_CITAS = 'bf_citas';
const KEY_BLOQUEOS = 'bf_bloqueos';
const KEY_CANDADO = 'bf_candado';
const KEY_ARCHIVO = 'bf_archivo';
const DIAS_ARCHIVO = 90;

/* Si cambias precios, duraciones u horarios en index.html, cámbialos aquí también */
const SERVICIOS = {
  'Corte Normal': { precio: 100, min: 30 },
  'Desvanecidos': { precio: 100, min: 30 },
  'Delineado de Barba + Corte': { precio: 100, min: 30 },
  'Corte con Navaja': { precio: 100, min: 30 },
  'Cejas': { precio: 100, min: 30 },
  'Reservación de Cita': { precio: 100, min: 30 }
};
/* Solo uno de estos por cita */
const CORTES = ['Corte Normal', 'Desvanecidos', 'Delineado de Barba + Corte', 'Corte con Navaja'];
const ESTILOS = ['Low Fade', 'Mid Fade', 'High Fade', 'Tijera arriba', 'Barba definida', 'Diseño / Línea'];
const HORA_INICIO = 7;
const HORA_FIN = 20;
const INTERVALO = 30;
const MARGEN = 10;
const DIAS_DESCANSO = [];   // 0 = domingo ... 6 = sábado
const MAX_DIAS = 30;
const MAX_FALLOS = 10;      // contraseñas incorrectas por IP cada 15 minutos

const dos = (n) => String(n).padStart(2, '0');
const aMin = (h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));
const aHora = (m) => `${dos(Math.floor(m / 60))}:${dos(m % 60)}`;
const soloDigitos = (v) => String(v || '').replace(/\D/g, '');
const esFecha = (f) => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f) && !Number.isNaN(Date.parse(f)) && new Date(f).toISOString().startsWith(f);
const esHora = (h) => typeof h === 'string' && /^\d{2}:(00|30)$/.test(h) && aMin(h) >= HORA_INICIO * 60 && aMin(h) < HORA_FIN * 60;

function ahora() {
  const p = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return { fecha: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}

/* Evita que dos cambios al mismo tiempo se pisen */
async function conCandado(tarea) {
  const marca = `${Date.now()}-${Math.random()}`;
  for (let i = 0; i < 40; i++) {
    if (await redis.set(KEY_CANDADO, marca, { nx: true, px: 8000 })) {
      try { return await tarea(); }
      finally { if ((await redis.get(KEY_CANDADO)) === marca) await redis.del(KEY_CANDADO); }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('OCUPADO_EL_SERVIDOR');
}

/* Aviso a Frank por Telegram. Solo funciona si existen las dos variables en Vercel */
async function avisar(titulo, c) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  const fecha = new Date(c.fecha + 'T12:00:00Z').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const text = `${titulo}\n${c.cliente} • ${c.telefono || 'sin teléfono'}\n${fecha}, ${c.hora} h\n${(c.servicios || []).join(' + ')} • $${c.total}`;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }), signal: AbortSignal.timeout(3000)
    });
    if (!r.ok) console.error('Telegram respondió', r.status);
  } catch (e) { console.error('No se pudo avisar por Telegram:', e.name); }
}

/* Arma la cita en el servidor: nunca se guarda tal cual llega del celular */
function armarCita(c, deFrank) {
  if (!c || typeof c !== 'object') return { error: 'DATOS' };
  const nombre = String(c.cliente || '').trim().replace(/\s+/g, ' ');
  const telefono = String(c.telefono || '').trim();
  const digitos = soloDigitos(telefono);
  const servicios = Array.isArray(c.servicios) ? [...new Set(c.servicios)] : [];
  const estilos = Array.isArray(c.estilos) ? [...new Set(c.estilos)].filter((e) => ESTILOS.includes(e)) : [];
  if (!/^[A-Z2-9]{10}$/.test(c.id) || nombre.length < 2 || nombre.length > 60) return { error: 'DATOS' };
  const sinTelefono = deFrank && !telefono;
  if (!sinTelefono && (telefono.length > 18 || digitos.length < 10 || digitos.length > 13)) return { error: 'DATOS' };
  if (!servicios.length || !servicios.every((s) => Object.hasOwn(SERVICIOS, s))) return { error: 'DATOS' };
  if (servicios.filter((s) => CORTES.includes(s)).length > 1) return { error: 'DATOS' };
  if (!esFecha(c.fecha) || !esHora(c.hora)) return { error: 'DATOS' };

  const duracion = servicios.reduce((a, s) => a + SERVICIOS[s].min, 0);
  const total = servicios.reduce((a, s) => a + SERVICIOS[s].precio, 0);
  const inicio = aMin(c.hora);
  if (inicio + duracion > HORA_FIN * 60) return { error: 'DATOS' };

  const a = ahora();
  if (c.fecha < a.fecha || (!deFrank && c.fecha === a.fecha && inicio <= a.min + MARGEN)) return { error: 'PASADO' };
  const dias = (Date.parse(c.fecha) - Date.parse(a.fecha)) / 86400000;
  if (dias > MAX_DIAS || DIAS_DESCANSO.includes(new Date(c.fecha).getUTCDay())) return { error: 'DATOS' };

  const bloques = Array.from({ length: Math.ceil(duracion / INTERVALO) }, (_, i) => aHora(inicio + i * INTERVALO));
  return {
    cita: {
      id: c.id, codigo: 'BF-' + c.id.slice(0, 5), cliente: nombre, telefono,
      fecha: c.fecha, hora: c.hora, servicios, estilos, total, duracion, bloques,
      estado: 'confirmada', creadoEn: Date.now()
    }
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'METODO' });

  const { op, clave, ...datos } = req.body || {};
  const adminClave = process.env.ADMIN_PASSWORD;

  try {
    let esAdmin = false;
    if (clave) {
      const ip = String(req.headers['x-forwarded-for'] || 'sin-ip').split(',')[0].trim();
      const llave = `bf_fallos:${ip}`;
      if (Number(await redis.get(llave)) >= MAX_FALLOS) return res.status(429).json({ error: 'DEMASIADOS_INTENTOS' });
      esAdmin = Boolean(adminClave) && clave === adminClave;
      if (!esAdmin && (await redis.incr(llave)) === 1) await redis.expire(llave, 900);
    }

    if (op === 'login') {
      if (!esAdmin) return res.status(401).json({ error: 'NO_ADMIN' });
      return res.status(200).json({ ok: true });
    }

    if (op === 'estado') {
      const citas = (await redis.get(KEY_CITAS)) || [];
      const bloqueos = (await redis.get(KEY_BLOQUEOS)) || [];
      const desde = esFecha(datos.desde) ? datos.desde : ahora().fecha;
      const ids = new Set(Array.isArray(datos.ids) ? datos.ids.slice(-200) : []);
      const ocupados = [
        ...citas.filter((c) => c.fecha >= desde && c.estado !== 'cancelada')
          .flatMap((c) => (c.bloques || [c.hora]).map((h) => ({ fecha: c.fecha, hora: h, tipo: 'cita' }))),
        ...bloqueos.filter((b) => b.fecha >= desde).map((b) => ({ fecha: b.fecha, hora: b.hora, tipo: 'bloqueo' }))
      ];
      return res.status(200).json({
        ocupados,
        citas: citas.filter((c) => ids.has(c.id)),
        admin: esAdmin,
        agenda: esAdmin ? citas.filter((c) => c.fecha >= desde) : undefined
      });
    }

    if (op === 'crear') {
      const { cita, error } = armarCita(datos.cita, esAdmin);
      if (error) return res.status(400).json({ error });

      const [codigo, cuerpo] = await conCandado(async () => {
        const citas = (await redis.get(KEY_CITAS)) || [];
        const bloqueos = (await redis.get(KEY_BLOQUEOS)) || [];
        if (citas.some((c) => c.id === cita.id)) return [400, { error: 'DATOS' }];

        const ocupadas = new Set([
          ...citas.filter((c) => c.fecha === cita.fecha && c.estado !== 'cancelada').flatMap((c) => c.bloques || [c.hora]),
          ...bloqueos.filter((b) => b.fecha === cita.fecha).map((b) => b.hora)
        ]);
        if (cita.bloques.some((b) => ocupadas.has(b))) return [409, { error: 'OCUPADO' }];

        /* Solo cuentan las citas que todavía no pasan */
        const hoy = ahora().fecha;
        const tel = soloDigitos(cita.telefono).slice(-10);
        const proximas = citas.filter((c) => c.estado === 'confirmada' && c.fecha >= hoy && soloDigitos(c.telefono).slice(-10) === tel);
        if (!esAdmin && proximas.length >= 3) return [429, { error: 'LIMITE' }];

        citas.push(cita);
        /* Las canceladas o sin asistencia de hace meses pasan al archivo. Las visitas se quedan (lealtad). */
        const limite = new Date(Date.parse(hoy) - DIAS_ARCHIVO * 86400000).toISOString().slice(0, 10);
        const esVieja = (c) => c.fecha < limite && c.estado !== 'asistio';
        const viejas = citas.filter(esVieja);
        if (viejas.length) await redis.set(KEY_ARCHIVO, [...((await redis.get(KEY_ARCHIVO)) || []), ...viejas]);
        await redis.set(KEY_CITAS, citas.filter((c) => !esVieja(c)));
        return [200, { ok: true }];
      });
      if (codigo === 200 && !esAdmin) await avisar('✂️ Nueva cita', cita);
      return res.status(codigo).json(cuerpo);
    }

    if (op === 'estado-cita') {
      const nuevo = datos.estado;
      if (!['confirmada', 'asistio', 'cancelada'].includes(nuevo)) return res.status(400).json({ error: 'DATOS' });
      if (nuevo !== 'cancelada' && !esAdmin) return res.status(401).json({ error: 'NO_ADMIN' });

      let cancelada = null;
      const [codigo, cuerpo] = await conCandado(async () => {
        const citas = (await redis.get(KEY_CITAS)) || [];
        const cita = citas.find((c) => c.id === datos.id);
        if (!cita) return [404, { error: 'NO_EXISTE' }];
        /* Una cita cancelada no revive, y el cliente no puede borrar una visita ya marcada */
        if (cita.estado === 'cancelada' || (!esAdmin && cita.estado !== 'confirmada')) return [409, { error: 'ESTADO' }];
        cita.estado = nuevo;
        await redis.set(KEY_CITAS, citas);
        if (nuevo === 'cancelada' && !esAdmin) cancelada = cita;
        return [200, { ok: true }];
      });
      if (cancelada) await avisar('❌ Cita cancelada', cancelada);
      return res.status(codigo).json(cuerpo);
    }

    if (op === 'bloquear' || op === 'liberar') {
      if (!esAdmin) return res.status(401).json({ error: 'NO_ADMIN' });
      const { fecha } = datos;
      const horas = Array.isArray(datos.horas) ? datos.horas.filter(esHora) : [];
      if (!esFecha(fecha) || !horas.length) return res.status(400).json({ error: 'DATOS' });

      return await conCandado(async () => {
        let bloqueos = (await redis.get(KEY_BLOQUEOS)) || [];
        if (op === 'liberar') bloqueos = bloqueos.filter((b) => !(b.fecha === fecha && horas.includes(b.hora)));
        else {
          const ya = new Set(bloqueos.map((b) => `${b.fecha}_${b.hora}`));
          horas.forEach((hora) => { if (!ya.has(`${fecha}_${hora}`)) bloqueos.push({ fecha, hora }); });
        }
        await redis.set(KEY_BLOQUEOS, bloqueos);
        return res.status(200).json({ ok: true });
      });
    }

    return res.status(400).json({ error: 'OP_INVALIDA' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'SERVIDOR' });
  }
}
