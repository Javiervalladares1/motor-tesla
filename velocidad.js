// Convierte lecturas de GPS imperfectas en una velocidad confiable y, si hay
// acelerómetro (celular), aprende hacia dónde apunta el carro para quitar el retraso.
(() => {
const metros = (a, b) => {
  const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos((a.lat + b.lat) * r / 2), y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371000;
};

class Velocimetro {
  constructor() { this.h = []; this.v = null; this.tv = 0; this.descartes = 0; this.quieto = 0; this.fallas = 0; this.fuente = 'ninguna'; this.cada = 0; }

  // f: {lat, lon, speed (m/s o null), prec (m), t (ms)}. Devuelve m/s, o null si no aporta nada nuevo.
  leer(f) {
    const u = this.h[this.h.length - 1];
    if (u && f.t <= u.t) return null;                       // lectura repetida de la caché
    if (u) { const d = (f.t - u.t) / 1000; this.cada = this.cada ? this.cada * 0.7 + d * 0.3 : d; }
    const igual = u && u.lat === f.lat && u.lon === f.lon;
    const directa = typeof f.speed === 'number' && f.speed >= 0 ? f.speed : null;
    // Posición idéntica justo después de ir en movimiento: casi siempre es el GPS trabado, no un frenazo.
    if (igual && this.v > 3 && (directa === null || this.fallas >= 2) && ++this.quieto < 4) return null;
    if (!igual) this.quieto = 0;
    this.h.push(f);
    while (this.h.length > 2 && f.t - this.h[0].t > 5000) this.h.shift();

    // Velocidad por posición. Ventana corta si el GPS es preciso; con sensor conviene
    // una más limpia, porque el retraso extra se compensa solo.
    let calc = null;
    const ventana = f.prec < 12 && !this.conSensor ? 900 : f.prec < 20 ? 1900 : 3800;
    let base = null;
    for (const x of this.h) if (f.t - x.t >= ventana && f.t - x.t < 9000) base = x;
    if (!base && this.h.length > 1 && f.t - this.h[0].t >= 900) base = this.h[0];
    if (base && f.prec <= 60) {
      const d = metros(base, f), dt = (f.t - base.t) / 1000;
      calc = d < Math.min(4, Math.max(1.5, f.prec * 0.25)) ? 0 : d / dt;
    }

    // Hay versiones que reportan 0 (o un valor congelado) aunque el carro avance.
    if (directa !== null && calc !== null) {
      const pegada = u && u.speed === f.speed;
      const mal = (directa < 0.5 && calc > 4) || (pegada && !igual && Math.abs(calc - directa) > 4);
            // Estar detenido no prueba que ya funcione: solo se perdona cuando coincide en movimiento.
      if (mal) this.fallas = Math.min(this.fallas + 1, 6);
      else if (directa > 2 && !pegada && Math.abs(calc - directa) < 3) this.fallas = Math.max(this.fallas - 0.5, 0);
    }
    let v;
    if (directa !== null && this.fallas < 2) { v = directa; this.fuente = 'directa'; }
    else {
      if (calc === null) return null;
      v = calc; this.fuente = 'calculada';
    }

    if (v > 90) return null;
    const dt = Math.max((f.t - this.tv) / 1000, 0.3);
    if (this.v !== null && Math.abs(v - this.v) / dt > 14 && ++this.descartes < 3) return null;
    this.descartes = 0; this.v = v; this.tv = f.t;
    return v;
  }
}

const RETRASOS = [0, 0.3, 0.6, 0.9, 1.2, 1.5];

function resolver(A, b) { // sistema 3×3 por Cramer
  const det = (m) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const D = det(A); if (Math.abs(D) < 1e-12) return [0, 0, 0];
  return [0, 1, 2].map((c) => { const m = A.slice(); for (let f = 0; f < 3; f++) m[f * 3 + c] = b[f]; return det(m) / D; });
}

// El celular puede ir en cualquier posición: por regresión contra los cambios de
// velocidad del GPS se halla el eje de avance y cuánto se retrasa ese GPS.
class Sensor {
  constructor() { this.reiniciar(); this.visto = false; }
  reiniciar() {
    this.m = []; this.lp = [0, 0, 0]; this.g0 = null; this.previo = null; this.activo = false; this.w = [0, 0, 0]; this.retraso = 0; this.r2 = 0; this.utiles = 0;
    this.ac = RETRASOS.map(() => ({ A: new Array(9).fill(0), b: [0, 0, 0], gg: 0 }));
  }
  // a: aceleración sin gravedad; g: gravedad; t en segundos
  mover(a, g, t) {
    this.visto = true;
    const n = Math.hypot(...g);
    if (n > 5) {
      const u = g.map((x) => x / n);
      if (!this.g0) this.g0 = u;
      this.incl = (this.incl ?? 1) * 0.98 + 0.02 * (u[0] * this.g0[0] + u[1] * this.g0[1] + u[2] * this.g0[2]);
      if (this.incl < 0.88) { this.reiniciar(); this.incl = 1; this.g0 = u; } // movieron el celular: aprender de nuevo
    }
    const u = this.m[this.m.length - 1], dt = u ? t - u.t : 0.02;
    if (dt <= 0) return;
    const k = 1 - Math.exp(-dt / 0.12);
    for (let i = 0; i < 3; i++) this.lp[i] += k * (a[i] - this.lp[i]);
    this.m.push({ t, dt: Math.min(dt, 0.1), a });
    while (this.m[0].t < t - 8) this.m.shift();
  }
  media(t0, t1) {
    const s = [0, 0, 0]; let T = 0;
    for (const x of this.m) if (x.t > t0 && x.t <= t1) { T += x.dt; for (let i = 0; i < 3; i++) s[i] += x.a[i] * x.dt; }
    return T > (t1 - t0) * 0.6 ? s.map((x) => x / T) : null;
  }
  avance(a) { return Math.max(-10, Math.min(10, this.w[0] * a[0] + this.w[1] * a[1] + this.w[2] * a[2])); }
  aceleracion() { return this.avance(this.lp); }

  // Llega una velocidad del GPS; devuelve la velocidad estimada para este instante.
  gps(v, t) {
    const p = this.previo; this.previo = { v, t };
    if (!p || t - p.t > 3.5 || t - p.t < 0.3) return v;
    const g = (v - p.v) / (t - p.t);
    if (Math.abs(g) < 8) {
      if (Math.abs(g) > 0.6) this.utiles++;
      let mejor = null;
      RETRASOS.forEach((r, j) => {
        const s = this.media(p.t - r, t - r); if (!s) return;
        const c = this.ac[j], q = 0.985;
        c.gg = c.gg * q + g * g;
        for (let i = 0; i < 3; i++) { c.b[i] = c.b[i] * q + s[i] * g; for (let k = 0; k < 3; k++) c.A[i * 3 + k] = c.A[i * 3 + k] * q + s[i] * s[k]; }
        const R = c.A.slice(); R[0] += 0.5; R[4] += 0.5; R[8] += 0.5;
        const w = resolver(R, c.b);
        let wAw = 0; for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) wAw += w[i] * c.A[i * 3 + k] * w[k];
        const r2 = c.gg > 0 ? (2 * (w[0] * c.b[0] + w[1] * c.b[1] + w[2] * c.b[2]) - wAw) / c.gg : 0;
        if (!mejor || r2 > mejor.r2) mejor = { r2, w, r };
      });
      if (mejor) {
        this.r2 = mejor.r2; this.w = mejor.w; this.retraso = mejor.r;
        const n = Math.hypot(...mejor.w);
        this.activo = this.utiles >= 6 && n > 0.5 && n < 1.6 && mejor.r2 > (this.activo ? 0.5 : 0.65);
      }
    }
    if (!this.activo) return v;
    const s = this.retraso ? this.media(t - this.retraso, t) : null;
    return s ? Math.max(0, v + this.avance(s) * this.retraso) : v;
  }
}

globalThis.Velocimetro = Velocimetro; globalThis.Sensor = Sensor;
})();
