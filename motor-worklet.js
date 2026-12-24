// Motor virtual: caja de cambios + síntesis de escape, todo en el hilo de audio
// para que siga sonando aunque el navegador quede minimizado.

const V8_CRUZADO = [0, 1, 1, 0, 1, 0, 0, 1]; // orden 1-8-4-3-6-5-7-2: el "burbujeo" sale de aquí
const alterno = (n) => Array.from({ length: n }, (_, i) => i % 2);

const MOTORES = {
  v8:    { bancos: V8_CRUZADO, corte: 6600, ralenti: 720,  tubos: [11.3, 12.9], rebote: 0.62, brillo: 0.55, aspereza: 0.35, cuerpo: [92, 240],  estallidos: 0.8, turbo: 0, nivel: 1 },
  v8p:   { bancos: alterno(8), corte: 9000, ralenti: 950,  tubos: [5.6, 6.3],   rebote: 0.55, brillo: 1.0,  aspereza: 0.28, cuerpo: [210, 620], estallidos: 1.0, turbo: 0, nivel: 1 },
  v10:   { bancos: alterno(10), corte: 8700, ralenti: 900, tubos: [6.6, 7.5],   rebote: 0.6,  brillo: 0.95, aspereza: 0.3,  cuerpo: [180, 540], estallidos: 1.0, turbo: 0, nivel: 1 },
  v12:   { bancos: alterno(12), corte: 8800, ralenti: 850, tubos: [5.0, 5.5],   rebote: 0.6,  brillo: 0.9,  aspereza: 0.18, cuerpo: [230, 700], estallidos: 0.5, turbo: 0, nivel: 1 },
  boxer: { bancos: alterno(6), corte: 8400, ralenti: 850,  tubos: [7.4, 8.8],   rebote: 0.58, brillo: 0.85, aspereza: 0.45, cuerpo: [150, 430], estallidos: 0.7, turbo: 0, nivel: 1 },
  l4t:   { bancos: [0, 0, 0, 0], corte: 7300, ralenti: 850, tubos: [9.2, 9.2],  rebote: 0.55, brillo: 0.75, aspereza: 0.4,  cuerpo: [125, 380], estallidos: 1.0, turbo: 1, nivel: 1 },
};

// Velocidad (km/h) a la que cada marcha llega al corte. Son cortas a propósito:
// así hay cambios de marcha audibles manejando a velocidad de ciudad.
const MARCHAS = [42, 68, 98, 132, 178, 240];

const lim = (x, a, b) => (x < a ? a : x > b ? b : x);
const mezcla = (a, b, t) => a + (b - a) * t;

class Tubo {
  constructor(sr) { this.b = new Float32Array(Math.ceil(sr * 0.03)); this.i = 0; this.lp = 0; }
  paso(x, retardo, rebote, k) {
    const n = this.b.length;
    let p = this.i - retardo; if (p < 0) p += n;
    const i0 = p | 0, f = p - i0;
    const y = this.b[i0] * (1 - f) + this.b[(i0 + 1) % n] * f;
    this.lp += k * (y - this.lp);
    const s = x - rebote * this.lp;     // el extremo abierto refleja con signo invertido
    this.b[this.i] = s;
    this.i = (this.i + 1) % n;
    return s;
  }
}

class Resonador { // filtro de estado variable, salida pasabanda
  constructor() { this.l = 0; this.b = 0; }
  paso(x, f, q) {
    const h = x - this.l - q * this.b;
    this.b += f * h; this.l += f * this.b;
    return this.b * q;
  }
}

class Motor {
  constructor(sr) {
    this.sr = sr;
    this.modo = 'carro';
    this.estado = 'apagado'; // apagado | arranque | encendido
    this.tEstado = 0;
    this.gas = 0; this.freno = 0;
    this.v = 0; this.a = 0; this.vSuave = 0; this.edadGps = 99; this.edadAcel = 99;
    this.marcha = 0; this.tCambio = 9; this.tipoCambio = 0;
    this.rpm = 0; this.carga = 0; this.cargaPrevia = 0;
    this.fase = 0; this.cil = 0;
    this.p = [{ e: 0, s1: 0, s2: 0 }, { e: 0, s1: 0, s2: 0 }];
    this.tubos = [new Tubo(sr), new Tubo(sr)];
    this.res = [new Resonador(), new Resonador(), new Resonador(), new Resonador()];
    this.salLp = [0, 0]; this.salLp2 = [0, 0]; this.dcX = [0, 0]; this.dcY = [0, 0];
    this.adm = new Resonador();
    this.estallido = 0; this.presion = 0; this.faseTurbo = 0; this.descarga = 0;
    this.faseMarcha = 0; this.vol = 0; this.sigGas = 0;
    this.elegir('v8');
  }

  elegir(id) {
    this.m = MOTORES[id] || MOTORES.v8;
    // Ningún cilindro empuja exactamente igual que otro.
    this.dif = this.m.bancos.map((_, i) => 1 + 0.13 * Math.sin(i * 2.4 + 1));
    this.cil = Math.floor(this.fase * this.m.bancos.length) % this.m.bancos.length;
  }

  encender() { if (this.estado === 'apagado') { this.estado = 'arranque'; this.tEstado = 0; } }
  apagar() { this.estado = 'apagado'; this.tEstado = 0; this.v = this.a = 0; this.edadGps = 99; }

  cambiarModo(modo) {
    this.modo = modo; this.v = this.vSuave = this.a = 0; this.gas = this.freno = 0;
    this.marcha = 0; this.edadGps = 99;
  }

  // Lectura del GPS (m/s). Llega ~1 vez por segundo; entre lecturas se extrapola.
  gps(v) {
    const dt = lim(this.edadGps, 0.2, 3), r = v - this.v;
    if (this.edadGps > 8) { this.v = v; this.a = 0; }
    else { this.v += 0.7 * r; if (this.edadAcel > 0.3) this.a = lim(this.a + 0.55 * r / dt, -10, 10); }
    if (v < 0.6) { this.v = 0; this.a = 0; }
    this.edadGps = 0;
  }

  // Aceleración del sensor del celular (m/s²), ya orientada hacia adelante
  acel(a) { this.a = this.v === 0 && a < 0.7 ? 0 : a; this.edadAcel = 0; }

  control(dt) {
    const m = this.m;
    this.tEstado += dt; this.tCambio += dt; this.edadGps += dt; this.edadAcel += dt;

    let pide;
    if (this.modo === 'prueba') {
      const empuje = this.estado === 'encendido' ? this.gas * 5.5 * Math.max(0, 1 - this.v / 70) : 0;
      this.a = empuje - this.freno * 8 - (this.v > 0.05 ? 0.35 + this.v * 0.02 : 0);
      this.v = Math.max(0, this.v + this.a * dt);
      this.vSuave = this.v;
      pide = this.gas;
    } else {
      if (this.edadGps < 1.6 || (this.edadAcel < 0.3 && this.edadGps < 6)) this.v = Math.max(0, this.v + this.a * dt);
      else this.a *= Math.exp(-dt / 0.5);
      if (this.edadGps > 20) this.v *= Math.exp(-dt / 2); // túnel largo o GPS perdido
      this.vSuave += (this.v - this.vSuave) * (1 - Math.exp(-dt / (this.edadAcel < 0.3 ? 0.12 : 0.25)));
      if (this.v === 0 && this.vSuave < 0.05) this.vSuave = 0;
      pide = this.vSuave > 0.8 ? lim((this.a + 0.35 + this.vSuave * 0.012) / 3.2, 0, 1) : this.gas;
    }

    const kmh = this.vSuave * 3.6;
    const neutro = this.modo === 'carro' && this.vSuave <= 0.8;
    let objetivo, tau;

    if (this.estado === 'apagado') {
      objetivo = 0; tau = 0.35; pide = 0;
    } else if (this.estado === 'arranque') {
      pide = 0.1;
      if (this.tEstado < 0.75) { objetivo = 230 + 50 * Math.sin(this.tEstado * 40); tau = 0.04; }
      else { objetivo = m.ralenti * 2.3; tau = 0.09; pide = 0.6; }
      if (this.tEstado > 1.15) this.estado = 'encendido';
    } else if (neutro) {
      this.marcha = 0;
      objetivo = mezcla(m.ralenti, m.corte * 1.03, this.gas);
      tau = objetivo > this.rpm ? 0.28 : 0.5;
    } else {
      const en = (g) => (kmh / MARCHAS[g]) * m.corte;
      const sube = mezcla(0.38, 0.95, this.carga) * m.corte;
      const baja = mezcla(0.2, 0.45, this.carga) * m.corte;
      if (this.tCambio > 0.55) {
        if (this.marcha < 5 && en(this.marcha) > sube) { this.marcha++; this.tCambio = 0; this.tipoCambio = 1; }
        else if (this.marcha > 0 && en(this.marcha) < baja && en(this.marcha - 1) < sube * 0.85) {
          this.marcha--; this.tCambio = 0; this.tipoCambio = -1;
        }
      }
      objetivo = en(this.marcha);
      // Embrague patinando al salir
      if (this.marcha === 0) objetivo = Math.max(objetivo, m.ralenti + this.carga * 0.26 * m.corte);
      objetivo = Math.max(objetivo, m.ralenti);
      tau = this.tCambio < 0.4 ? 0.07 : 0.05;
      if (this.tCambio < 0.14) pide = this.tipoCambio > 0 ? 0 : Math.max(pide, 0.55);
    }

    // Corte de inyección al llegar al límite
    if (this.rpm > m.corte) this.tCorte = 0.045;
    if (this.tCorte > 0) { this.tCorte -= dt; pide = 0; if (neutro) objetivo = m.corte * 0.93, tau = 0.12; }

    const vibra = this.estado === 'encendido' ? 1 + (Math.random() - 0.5) * 0.02 : 1;
    this.rpm += (objetivo * vibra - this.rpm) * (1 - Math.exp(-dt / tau));
    this.carga += (pide - this.carga) * (1 - Math.exp(-dt / (pide > this.carga ? 0.07 : 0.05)));

    // Estallidos de escape al soltar el acelerador a altas vueltas
    this.calor = Math.max((this.calor || 0) * Math.exp(-dt / 0.9), this.carga);
    const giro = this.rpm / m.corte;
    if (this.estado === 'encendido' && this.carga < 0.12 && giro > 0.38 && this.calor > 0.3 &&
        Math.random() < dt * 16 * m.estallidos * this.calor) this.estallido = 0.6 + Math.random() * 0.9;

    if (m.turbo) {
      const meta = this.carga * lim((giro - 0.2) / 0.35, 0, 1);
      if (this.presion > 0.45 && this.carga < 0.15) { this.descarga = this.presion; this.presion *= 0.15; }
      this.presion += (meta - this.presion) * (1 - Math.exp(-dt / (meta > this.presion ? 0.45 : 0.2)));
    } else this.presion = this.descarga = 0;
  }

  procesar(L, R) {
    const n = L.length, sr = this.sr, m = this.m;
    this.control(n / sr);
    const nc = m.bancos.length, giro = lim(this.rpm / m.corte, 0, 1.1), carga = this.carga;
    const arrancando = this.estado === 'arranque' && this.tEstado < 0.75;
    const inc = this.rpm / 120 / sr;                       // ciclos de 720° por muestra
    const intervalo = 1 / Math.max(inc * nc, 1e-6);        // muestras entre explosiones
    const tau = lim(intervalo * mezcla(0.2, 0.1, carga), sr * 0.00012, sr * 0.004);
    const k = 1 - Math.exp(-1 / tau);
    const fuerza = arrancando ? 0.18 : (0.55 + 0.45 * carga) * (0.85 + 0.25 * giro) * lim(this.rpm / 400, 0, 1);
    const kReb = 1 - Math.exp(-2 * Math.PI * mezcla(900, 3800, m.brillo * (0.35 + 0.65 * carga)) / sr);
    const corteHz = mezcla(420, 1100, giro) + m.brillo * (600 * giro + 5200 * carga * (0.35 + giro));
    const kSal = 1 - Math.exp(-2 * Math.PI * Math.min(corteHz, sr * 0.4) / sr);
    const empuje = 0.9 + 1.7 * carga;
    const f1 = 2 * Math.sin(Math.PI * m.cuerpo[0] / sr), f2 = 2 * Math.sin(Math.PI * m.cuerpo[1] * (1 + 0.25 * giro) / sr);
    const fAdm = 2 * Math.sin(Math.PI * (300 + 1500 * giro) / sr);
    const kEst = Math.exp(-1 / (sr * 0.009)), kDes = Math.exp(-1 / (sr * 0.13));
    const d0 = m.tubos[0] * sr / 1000, d1 = m.tubos[1] * sr / 1000;
    const metaVol = this.estado === 'apagado' && this.rpm < 60 ? 0 : 1;

    for (let i = 0; i < n; i++) {
      this.vol += (metaVol - this.vol) * 0.0006;
      const ruido = Math.random() * 2 - 1;
      this.fase += inc; if (this.fase >= 1) this.fase -= 1;
      const pos = this.fase * nc, c = Math.min(pos | 0, nc - 1);
      const p = this.p;
      let e0 = p[0].e, e1 = p[1].e; p[0].e = p[1].e = 0;
      if (c !== this.cil) {
        this.cil = c;
        const amp = fuerza * this.dif[c] * (1 + (Math.random() - 0.5) * mezcla(0.35, 0.1, carga)) * tau * Math.E;
        const fr = lim((pos - c) / (inc * nc), 0, 1);      // reparte el pulso entre dos muestras: menos aliasing
        if (m.bancos[c] === 0) { e0 += amp * fr; p[0].e = amp * (1 - fr); }
        else { e1 += amp * fr; p[1].e = amp * (1 - fr); }
      }
      this.estallido *= kEst;
      const pop = this.estallido * ruido * 1.5;
      const asp = m.aspereza * (0.4 + carga);
      let q = p[0]; q.s1 += k * (e0 - q.s1); q.s2 += k * (q.s1 - q.s2);
      const x0 = q.s2 * (1 + ruido * asp) + pop;
      q = p[1]; q.s1 += k * (e1 - q.s1); q.s2 += k * (q.s1 - q.s2);
      const x1 = q.s2 * (1 - ruido * asp) + pop * 0.7;

      const y0 = this.tubos[0].paso(x0 + 0.22 * x1, d0, m.rebote, kReb);
      const y1 = this.tubos[1].paso(x1 + 0.22 * x0, d1, m.rebote, kReb);

      const admision = this.adm.paso(ruido, fAdm, 0.5) * (0.02 + 0.16 * carga * giro);
      let extra = admision;
      if (arrancando) {
        this.faseMarcha += (this.rpm * 1.9) / sr; if (this.faseMarcha > 1) this.faseMarcha -= 1;
        extra += (this.faseMarcha * 2 - 1) * 0.07 + ruido * 0.02;
      }
      if (m.turbo) {
        this.faseTurbo += (1800 + 6200 * this.presion) / sr; if (this.faseTurbo > 1) this.faseTurbo -= 1;
        this.descarga *= kDes;
        extra += Math.sin(this.faseTurbo * 6.28318) * 0.022 * this.presion * this.presion;
        extra += ruido * 0.32 * this.descarga * (0.7 + 0.3 * Math.sin(this.descarga * 60));
      }

      for (let ch = 0; ch < 2; ch++) {
        const y = ch ? y1 * 0.72 + y0 * 0.38 : y0 * 0.72 + y1 * 0.38;
        // quita la componente continua antes de saturar
        const hp = y - this.dcX[ch] + 0.9975 * this.dcY[ch];
        this.dcX[ch] = y; this.dcY[ch] = hp;
        const cuerpo = this.res[ch * 2].paso(hp, f1, 0.45) * 1.5 + this.res[ch * 2 + 1].paso(hp, f2, 0.5) * 1.1;
        const s = Math.tanh((hp * 0.75 + cuerpo) * empuje);
        this.salLp[ch] += kSal * (s - this.salLp[ch]);
        this.salLp2[ch] += kSal * (this.salLp[ch] - this.salLp2[ch]);
        const o = (this.salLp2[ch] * mezcla(1.15, 0.8, carga) * m.nivel + extra) * this.vol * 0.7;
        if (ch) R[i] = o; else L[i] = o;
      }
    }
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('motor', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.motor = new Motor(sampleRate); this.n = 0;
      this.port.onmessage = ({ data: d }) => {
        const m = this.motor;
        if (d.motor) m.elegir(d.motor);
        if (d.modo) m.cambiarModo(d.modo);
        if (d.gas !== undefined) m.gas = d.gas;
        if (d.freno !== undefined) m.freno = d.freno;
        if (d.gps !== undefined) m.gps(d.gps);
        if (d.acel !== undefined) m.acel(d.acel);
        if (d.encender === true) m.encender();
        if (d.encender === false) m.apagar();
      };
    }
    process(_, [sal]) {
      this.motor.procesar(sal[0], sal[1] || sal[0]);
      if (++this.n % 8 === 0) {
        const m = this.motor;
        this.port.postMessage({ rpm: m.rpm, kmh: m.vSuave * 3.6, marcha: m.marcha, carga: m.carga, estado: m.estado,
          neutro: m.modo === 'carro' ? m.vSuave <= 0.8 : m.v < 0.05 });
      }
      return true;
    }
  });
} else {
  globalThis.Motor = Motor; globalThis.MOTORES = MOTORES;
}
