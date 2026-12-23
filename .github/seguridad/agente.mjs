// Agente de seguridad: revisa el proyecto y arregla lo que se puede arreglar sin riesgo.
//   node .github/seguridad/agente.mjs revisar    deja informe.md y termina en error si hay fallas
//   node .github/seguridad/agente.mjs corregir   cambia archivos (dependencias); no sube nada
// Falla = hay que arreglarlo. Aviso = conviene, pero no detiene nada.
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const modo = process.argv[2] || 'revisar';
const SALIDA = process.env.SALIDA_AGENTE || tmpdir();
const hallazgos = [];
const anotar = (nivel, tema, donde, que, arreglable = false) => hallazgos.push({ nivel, tema, donde, que, arreglable });

function correr(cmd, args, opciones = {}) {
  try {
    const texto = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64e6, timeout: 300000, ...opciones });
    return { bien: true, texto };
  } catch (e) {
    return { bien: false, texto: `${e.stdout || ''}`, error: `${e.stderr || e.message}` };
  }
}
// En GitHub, si no se sabe si el repositorio es público se trata como público, para no mostrar de más.
const esPublico = () => {
  if (process.env.REPO_PUBLICO) return process.env.REPO_PUBLICO === 'true';
  if (!process.env.GITHUB_ACTIONS) return false;
  return correr('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}`, '--jq', '.private']).texto.trim() !== 'true';
};
const PUBLICO = esPublico();
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
const leer = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const archivos = correr('git', ['ls-files', '-z']).texto.split('\0').filter((f) => f && !f.includes('node_modules/'));

// ---------- Dependencias ----------
const proyectos = archivos.filter((f) => path.basename(f) === 'package.json').map((f) => {
  const p = json(leer(f)) || {};
  return { carpeta: path.dirname(f), p, usa: Object.keys({ ...p.dependencies, ...p.devDependencies }).length > 0 };
}).filter((x) => x.usa);
const candado = (x) => existsSync(path.join(x.carpeta, 'package-lock.json'));

function auditar(carpeta, soloProduccion) {
  const r = correr('npm', ['audit', '--json', '--package-lock-only', ...(soloProduccion ? ['--omit=dev'] : [])], { cwd: carpeta });
  const a = json(r.texto);
  return a?.vulnerabilities ? Object.values(a.vulnerabilities) : null;
}

// npm a veces promete un parche que no existe, así que se prueba en una copia y se mira qué desapareció.
// Nunca sube versiones mayores.
function probarParche(x, antes) {
  const copia = mkdtempSync(path.join(tmpdir(), 'npm-'));
  for (const f of ['package.json', 'package-lock.json', '.npmrc']) if (existsSync(path.join(x.carpeta, f))) copyFileSync(path.join(x.carpeta, f), path.join(copia, f));
  const base = ['--package-lock-only', '--ignore-scripts', '--no-fund'];
  correr('npm', ['audit', 'fix', ...base], { cwd: copia });
  const fijas = antes.filter((v) => v.isDirect && v.fixAvailable?.name === v.name && !v.fixAvailable.isSemVerMajor);
  if (fijas.length) correr('npm', ['install', ...base, '--no-audit', ...fijas.map((v) => `${v.name}@^${v.fixAvailable.version}`)], { cwd: copia });
  const quedan = auditar(copia, false)?.map((v) => v.name);
  return { copia, arregla: quedan ? antes.filter((v) => !quedan.includes(v.name)).map((v) => v.name) : [] };
}

function dependencias() {
  for (const x of proyectos) {
    if (!candado(x)) {
      anotar('aviso', 'Dependencias', x.carpeta, 'Falta package-lock.json: cada instalación puede traer versiones distintas', true);
      continue;
    }
    const todas = auditar(x.carpeta, false), prod = auditar(x.carpeta, true);
    if (!todas || !prod) { anotar('aviso', 'Dependencias', x.carpeta, 'npm audit no respondió; no se pudo revisar'); continue; }
    if (!todas.length) continue;
    const { arregla } = probarParche(x, todas);
    const graves = (l) => l.filter((v) => v.severity === 'high' || v.severity === 'critical').map((v) => v.name);
    const lista = (l) => l.slice(0, 8).join(', ');
    const urgentes = graves(prod).filter((n) => arregla.includes(n)), sinParche = graves(todas).filter((n) => !arregla.includes(n));
    if (urgentes.length) anotar('falla', 'Dependencias', x.carpeta, `Fallos graves con parche disponible: ${lista(urgentes)}`, true);
    else if (arregla.length) anotar('aviso', 'Dependencias', x.carpeta, `Parches disponibles: ${lista(arregla)}`, true);
    if (sinParche.length) anotar('aviso', 'Dependencias', x.carpeta, `Graves sin parche compatible: ${lista(sinParche)}`);
  }
}

function corregirDependencias() {
  for (const x of proyectos) {
    if (!candado(x)) {
      correr('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-fund', '--no-audit'], { cwd: x.carpeta });
      console.log(`${x.carpeta}: package-lock.json creado`);
    }
    const antes = auditar(x.carpeta, false);
    if (!antes?.length) continue;
    const { copia, arregla } = probarParche(x, antes);
    if (!arregla.length) continue;
    for (const f of ['package.json', 'package-lock.json']) copyFileSync(path.join(copia, f), path.join(x.carpeta, f));
    console.log(`${x.carpeta}: ${arregla.length} parches aplicados`);
  }
}

// ---------- Pruebas del proyecto ----------
function pruebas() {
  for (const x of proyectos) {
    const t = x.p.scripts?.test;
    if (!t || t.includes('no test specified') || !candado(x)) continue;
    const i = correr('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: x.carpeta });
    const r = i.bien ? correr('npm', ['test', '--silent'], { cwd: x.carpeta }) : i;
    if (r.bien) console.log(`${x.carpeta}: pruebas bien`);
    else { console.log(r.texto.slice(-3000), r.error.slice(-3000)); anotar('falla', 'Pruebas', x.carpeta, i.bien ? 'Las pruebas no pasan' : 'No se pudieron instalar las dependencias'); }
  }
}

// ---------- Secretos y llaves ----------
function secretos() {
  const encontrados = json(leer(process.env.GITLEAKS_JSON || ''));
  if (process.env.GITLEAKS_JSON && !encontrados) anotar('falla', 'Secretos', 'historial', 'El buscador de secretos no terminó');
  for (const s of encontrados || []) anotar('falla', 'Secretos', `${s.File}:${s.StartLine}`, `${s.RuleID} en ${s.Commit?.slice(0, 8)}. Cámbialo en su servicio: borrarlo del código no basta`);
  for (const f of archivos) {
    if (/\.(keystore|jks|p12|pfx|p8)$|(^|\/)\.env(\.(?!example|ejemplo)\w+)?$/i.test(f)) anotar(PUBLICO ? 'falla' : 'aviso', 'Llaves', f, 'Llave o archivo privado dentro del repositorio');
    if (!/\.(js|mjs|cjs|ts|kts?|gradle|py|java)$/.test(f) || /\.min\.|vendor\/|\/lib\/|\.github\/seguridad\/|(^|\/)prueba/.test(f)) continue;
    leer(f).split('\n').forEach((l, i) => {
      if (l.length < 400 && /(store|key)Password\s*[=(]?\s*["'][^"'$]{3,}["']/.test(l)) anotar(PUBLICO ? 'falla' : 'aviso', 'Llaves', `${f}:${i + 1}`, 'Contraseña de firma escrita en el código');
      else if (l.length < 400 && /\b\w*(password|passwd|contrasena|_pass|\bpass)\w*\s*(===?|:|=)\s*["'][^"'\s]{4,}["']|["'](admin|host|root|user|usuario|pass|password|clave|qwerty)\d{1,6}["']/i.test(l)) anotar('falla', 'Secretos', `${f}:${i + 1}`, 'Contraseña escrita en el código');
    });
  }
}

// ---------- Páginas y GitHub Actions ----------
function paginas() {
  for (const f of archivos.filter((f) => f.endsWith('.html') && !/vendor\/|\/lib\//.test(f))) {
    const h = leer(f);
    for (const [t, url] of h.matchAll(/<script[^>]+src=["'](https?:\/\/[^"']+)["'][^>]*>/g)) {
      // Sin punto no es un sitio de internet: localhost o una IP por llenar.
      if (!t.includes('integrity=') && url.split('/')[2].includes('.')) anotar('aviso', 'Páginas', f, `Script de otro sitio sin integrity: ${url.split('/')[2]}`);
    }
    // Una app que abre archivos o tiene puente nativo necesita CSP: frena el código que venga dentro de un archivo.
    if (/(^|\/)www\/index\.html$/.test(f) && !/Content-Security-Policy/i.test(h)) anotar('aviso', 'Páginas', f, 'La app no tiene Content-Security-Policy');
  }
}

function flujos() {
  const z = json(leer(process.env.ZIZMOR_JSON || ''));
  if (process.env.ZIZMOR_JSON && !z) return anotar('aviso', 'Actions', '.github/workflows', 'zizmor no terminó; no se revisaron los flujos');
  const graves = /template-injection|github-env|insecure-commands|hardcoded-container|known-vulnerable/;
  const cuenta = {};
  for (const h of z || []) {
    const donde = h.locations?.[0]?.symbolic?.key?.Local?.given_path || '.github/workflows';
    const peligro = (graves.test(h.ident) && /High|Medium/.test(h.determinations?.severity)) || (h.ident === 'dangerous-triggers' && /pull_request_target/.test(leer(donde)));
    if (peligro) anotar('falla', 'Actions', donde, `${h.ident}: ${h.desc}`);
    else cuenta[h.ident] = (cuenta[h.ident] || 0) + 1;
  }
  const otros = Object.entries(cuenta).map(([k, n]) => `${k} (${n})`).join(', ');
  if (otros) anotar('aviso', 'Actions', '.github/workflows', otros);
}

// ---------- Firma de los APK publicados ----------
function firmas() {
  const repo = process.env.GITHUB_REPOSITORY, sdk = process.env.ANDROID_HOME;
  if (!repo || !sdk || !process.env.GH_TOKEN) return;
  const lista = json(correr('gh', ['api', `repos/${repo}/releases?per_page=6`]).texto) || [];
  const apks = lista.filter((r) => !r.draft).flatMap((r) => r.assets.filter((a) => a.name.endsWith('.apk') && a.size < 60e6).slice(0, 1).map((a) => ({ tag: r.tag_name, id: a.id, nombre: a.name }))).slice(0, 2);
  if (!apks.length) return;
  const bt = path.join(sdk, 'build-tools'), ver = readdirSync(bt).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop();
  const dir = mkdtempSync(path.join(tmpdir(), 'apk-'));
  for (const a of apks) {
    a.ruta = path.join(dir, `${a.id}.apk`);
    try {
      writeFileSync(a.ruta, execFileSync('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/${a.id}`], { maxBuffer: 80e6 }));
    } catch { return anotar('aviso', 'APK', a.tag, 'No se pudo descargar para revisar su firma'); }
    a.firma = /SHA-256 digest: (\w+)/.exec(correr(path.join(bt, ver, 'apksigner'), ['verify', '--print-certs', a.ruta]).texto)?.[1];
    a.depurable = /application-debuggable/.test(correr(path.join(bt, ver, 'aapt'), ['dump', 'badging', a.ruta]).texto);
  }
  const [nueva, vieja] = apks;
  if (vieja && nueva.firma && vieja.firma && nueva.firma !== vieja.firma) anotar('aviso', 'APK', `${vieja.tag} → ${nueva.tag}`, 'La firma cambió: quien tiene la app no puede actualizarla');
  if (nueva.depurable) anotar('aviso', 'APK', nueva.tag, 'Se publicó una compilación de depuración: con un cable se pueden leer los datos de la app');
}

// ---------- Informe ----------
function informe() {
  const fallas = hallazgos.filter((h) => h.nivel === 'falla'), avisos = hallazgos.filter((h) => h.nivel === 'aviso');
  const limpio = (t) => String(t).replace(/[|\r\n]/g, ' ').replace(/[<>`]/g, '');
  const tabla = (l) => ['| Tema | Dónde | Qué pasa |', '|---|---|---|', ...l.map((h) => `| ${h.tema} | ${limpio(h.donde)} | ${limpio(h.que)}${h.arreglable ? ' (lo arregla el agente)' : ''} |`)].join('\n');
  let t = `## Agente de seguridad\n\nFallas: ${fallas.length}. Avisos: ${avisos.length}.\n`;
  // En un repositorio público, el detalle le serviría a un atacante: solo se dice dónde buscar.
  if (PUBLICO) t += hallazgos.length ? '\nEl repositorio es público, así que aquí no va el detalle. Para verlo, corre `node .github/seguridad/agente.mjs revisar` en tu computadora.\n' : '';
  else t += (fallas.length ? `\n### Fallas\n\n${tabla(fallas)}\n` : '') + (avisos.length ? `\n### Avisos\n\n${tabla(avisos)}\n` : '');
  writeFileSync(path.join(SALIDA, 'informe.md'), t);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, t);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `fallas=${fallas.length}\narreglables=${hallazgos.filter((h) => h.arreglable).length}\npublico=${PUBLICO}\n`);
  console.log(t);
  if (fallas.length && !process.env.SIN_ERROR) process.exitCode = 1;
}

if (modo === 'corregir') corregirDependencias();
else if (modo === 'revisar') { dependencias(); pruebas(); secretos(); paginas(); flujos(); firmas(); informe(); }
else { console.error('Uso: agente.mjs revisar | corregir'); process.exitCode = 2; }
