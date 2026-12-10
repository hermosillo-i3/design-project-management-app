/**
 * Migra los datos del documento único state/main (o de un respaldo .json) a la
 * estructura por colecciones que usa index.html. Nunca modifica ni borra state/main.
 *
 * Uso:
 *   Solo análisis (no necesita credenciales):
 *     node scripts/migrate-to-collections.mjs --input respaldo.json --dry-run
 *
 *   Migrar desde un respaldo:
 *     node scripts/migrate-to-collections.mjs --input respaldo.json --credentials cuenta-servicio.json [--reset] [--yes]
 *
 *   Migrar leyendo state/main directamente:
 *     node scripts/migrate-to-collections.mjs --from-firestore --credentials cuenta-servicio.json [--reset] [--yes]
 *
 * Opciones:
 *   --dry-run   Solo muestra el análisis (tamaños, conteos, ids repetidos). No escribe nada.
 *   --reset     Borra las colecciones nuevas (projects, logs, tasks, entregas, comments,
 *               cotizaciones, kv, meta) antes de migrar. state/main no se toca.
 *   --yes       No pide confirmación del proyecto destino.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { createInterface } from 'readline/promises';

// Deben coincidir con las funciones equivalentes en index.html.
const LIST_COLLECTIONS = {
  gh4_proj: 'projects',
  gh4_log: 'logs',
  gh4_tasks: 'tasks',
  gh4_ent: 'entregas',
  gh4_comments: 'comments',
  gh4_cot: 'cotizaciones',
};
const KV_COLLECTION = 'kv';
const META_COLLECTION = 'meta';
const SCHEMA_DOC = 'schema';
const MAX_DOC_BYTES = 1000000;
const BATCH_LIMIT = 450;

function cleanValue(v) {
  if (v === undefined) return null;
  return JSON.parse(JSON.stringify(v));
}

function needsJsonEncoding(v, insideArray = false, depth = 0) {
  if (v === null || typeof v !== 'object') return false;
  if (depth > 18) return true;
  if (Array.isArray(v)) {
    if (insideArray) return true;
    return v.some(x => needsJsonEncoding(x, true, depth + 1));
  }
  return Object.keys(v).some(k => k === '' || needsJsonEncoding(v[k], false, depth + 1));
}

function itemDocIds(list) {
  const seen = {};
  return list.map((item, i) => {
    const hasId = item && typeof item === 'object' && item.id != null && String(item.id).trim() !== '';
    let base = hasId ? String(item.id).trim().replace(/\//g, '_') : 'noid_' + i;
    if (base === '.' || base === '..' || /^__.*__$/.test(base)) base = 'id_' + base;
    seen[base] = (seen[base] || 0) + 1;
    return seen[base] === 1 ? base : base + '__dup' + (seen[base] - 1);
  });
}

function kvDocId(key) {
  const id = encodeURIComponent(key);
  return (id === '.' || id === '..' || /^__.*__$/.test(id)) ? 'k_' + id : id;
}

function itemToDoc(item) {
  const c = cleanValue(item);
  if (needsJsonEncoding(c)) return { __json: JSON.stringify(c) };
  if (c && typeof c === 'object' && !Array.isArray(c)) return c;
  return { __value: c };
}

function kvToDoc(key, value) {
  const c = cleanValue(value);
  if (needsJsonEncoding(c)) return { k: key, json: JSON.stringify(c) };
  return { k: key, v: c };
}

const byteSize = v => Buffer.byteLength(JSON.stringify(v), 'utf8');
const kb = n => (n / 1024).toFixed(1).padStart(9) + ' KB';

// ── Argumentos ─────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
};

const inputPath = option('--input');
const credentialsPath = option('--credentials');
const fromFirestore = flag('--from-firestore');
const dryRun = flag('--dry-run');
const reset = flag('--reset');
const skipConfirm = flag('--yes');

function fail(msg) {
  console.error('\n✖ ' + msg + '\n');
  process.exit(1);
}

if (!inputPath && !fromFirestore) fail('Indica --input <respaldo.json> o --from-firestore.');
if (inputPath && fromFirestore) fail('Usa solo una fuente: --input o --from-firestore.');
if (!dryRun && !credentialsPath) fail('Falta --credentials <cuenta-de-servicio.json> (o usa --dry-run).');
if (fromFirestore && !credentialsPath) fail('--from-firestore necesita --credentials.');

// ── Fuente de datos ────────────────────────────────────────────
const EXPORT_FORMAT_KEYS = {
  proj: 'gh4_proj',
  log: 'gh4_log',
  tasks: 'gh4_tasks',
  ent: 'gh4_ent',
  comments: 'gh4_comments',
  cat: 'gh4_cat',
  notes: 'gh4_notes',
  execNotes: 'gh_exec_notes',
  cot: 'gh4_cot',
  cotCat: 'gh_cot_cat',
};

/** Acepta el archivo de "Exportar para Claude" (llaves gh4_*) o el de "Exportar JSON" (proj, log, ...). */
function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('El respaldo no es un objeto JSON válido.');
  const isExportFormat = 'proj' in raw && !('gh4_proj' in raw);
  if (!isExportFormat) {
    const cache = { ...raw };
    delete cache.exportado_en;
    return { cache, format: 'Exportar para Claude (estado completo)' };
  }
  const cache = {};
  for (const [from, to] of Object.entries(EXPORT_FORMAT_KEYS)) {
    if (raw[from] !== undefined && raw[from] !== null) cache[to] = raw[from];
  }
  for (const [id, text] of Object.entries(raw.execProjComments || {})) {
    cache['exec_proj_' + id] = text;
  }
  return { cache, format: 'Exportar JSON (parcial: no incluye preferencias de pantalla)' };
}

let db = null;
let projectId = null;

async function initFirestore() {
  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const serviceAccount = JSON.parse(readFileSync(resolve(credentialsPath), 'utf8'));
  projectId = serviceAccount.project_id;
  initializeApp({ credential: cert(serviceAccount), projectId });
  db = getFirestore();
}

// ── Análisis ───────────────────────────────────────────────────
function analyze(cache) {
  const report = { lists: [], kv: [], problems: [] };
  for (const [key, value] of Object.entries(cache)) {
    const coll = LIST_COLLECTIONS[key];
    if (coll) {
      if (!Array.isArray(value)) {
        report.problems.push(`${key} debería ser una lista y es ${typeof value}; se omitirá.`);
        continue;
      }
      const ids = itemDocIds(value);
      const noId = ids.filter(id => id.startsWith('noid_')).length;
      const dups = ids.filter(id => id.includes('__dup')).length;
      let biggest = 0;
      let encoded = 0;
      value.forEach(item => {
        const d = itemToDoc(item);
        if ('__json' in d) encoded++;
        biggest = Math.max(biggest, byteSize(d));
      });
      report.lists.push({ key, coll, count: value.length, size: byteSize(value), biggest, noId, dups, encoded });
      if (noId) report.problems.push(`${key}: ${noId} elemento(s) sin id (se guardan como noid_<posición>).`);
      if (dups) report.problems.push(`${key}: ${dups} elemento(s) con id repetido (se guardan como <id>__dupN).`);
      if (biggest > MAX_DOC_BYTES) report.problems.push(`${key}: hay un elemento de ${kb(biggest).trim()}, supera el límite de 1 MiB.`);
    } else {
      const d = kvToDoc(key, value);
      const size = byteSize(d);
      report.kv.push({ key, size, encoded: 'json' in d });
      if (size > MAX_DOC_BYTES) report.problems.push(`${key}: ${kb(size).trim()}, supera el límite de 1 MiB.`);
    }
  }
  return report;
}

function printReport(report, cache) {
  const total = byteSize(cache);
  console.log(`\nTamaño total del estado: ${kb(total).trim()} (límite de un documento: 1024 KB)\n`);

  console.log('Listas → un documento por elemento');
  console.log('  llave            colección       elementos     tamaño     mayor elemento');
  report.lists
    .sort((a, b) => b.size - a.size)
    .forEach(l => console.log(
      `  ${l.key.padEnd(16)} ${l.coll.padEnd(14)} ${String(l.count).padStart(9)} ${kb(l.size)} ${kb(l.biggest)}`
      + (l.encoded ? `   (${l.encoded} codificados como texto)` : '')
    ));

  console.log(`\nOtras llaves → colección "${KV_COLLECTION}" (${report.kv.length} documentos). Las 15 más pesadas:`);
  report.kv
    .sort((a, b) => b.size - a.size)
    .slice(0, 15)
    .forEach(k => console.log(`  ${k.key.padEnd(34)} ${kb(k.size)}${k.encoded ? '   (codificado como texto)' : ''}`));

  if (report.problems.length) {
    console.log('\nAvisos:');
    report.problems.forEach(p => console.log('  • ' + p));
  } else {
    console.log('\nSin avisos: todos los elementos tienen id único y caben en un documento.');
  }
}

// ── Escritura ──────────────────────────────────────────────────
async function commitInBatches(ops, label) {
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    ops.slice(i, i + BATCH_LIMIT).forEach(op => {
      if (op.remove) batch.delete(op.ref);
      else batch.set(op.ref, op.data);
    });
    await batch.commit();
    process.stdout.write(`\r  ${label}: ${Math.min(i + BATCH_LIMIT, ops.length)}/${ops.length}`);
  }
  if (ops.length) process.stdout.write('\n');
}

const TARGET_COLLECTIONS = [...Object.values(LIST_COLLECTIONS), KV_COLLECTION, META_COLLECTION];

async function countDocs(coll) {
  const snap = await db.collection(coll).count().get();
  return snap.data().count;
}

async function resetTargets() {
  for (const coll of TARGET_COLLECTIONS) {
    const refs = await db.collection(coll).listDocuments();
    await commitInBatches(refs.map(ref => ({ ref, remove: true })), `Borrando ${coll}`);
  }
}

async function migrate(cache, sourceLabel) {
  const ops = [];
  const expected = {};
  for (const [key, value] of Object.entries(cache)) {
    const coll = LIST_COLLECTIONS[key];
    if (coll) {
      if (!Array.isArray(value)) continue;
      const ids = itemDocIds(value);
      const order = [];
      ids.forEach((id, i) => {
        const data = itemToDoc(value[i]);
        if (byteSize(data) > MAX_DOC_BYTES) return;
        order.push(id);
        ops.push({ ref: db.collection(coll).doc(id), data });
      });
      expected[coll] = order.length;
      ops.push({ ref: db.collection(META_COLLECTION).doc('order_' + coll), data: { ids: order } });
    } else {
      const data = kvToDoc(key, value);
      if (byteSize(data) > MAX_DOC_BYTES) continue;
      ops.push({ ref: db.collection(KV_COLLECTION).doc(kvDocId(key)), data });
      expected[KV_COLLECTION] = (expected[KV_COLLECTION] || 0) + 1;
    }
  }
  await commitInBatches(ops, 'Escribiendo');

  await db.collection(META_COLLECTION).doc(SCHEMA_DOC).set({
    version: 2,
    source: sourceLabel,
    migratedAt: new Date().toISOString(),
    counts: expected,
  });

  console.log('\nVerificación (esperado → en Firestore):');
  let ok = true;
  for (const [coll, n] of Object.entries(expected)) {
    const actual = await countDocs(coll);
    const mark = actual === n ? '✔' : '✖';
    if (actual !== n) ok = false;
    console.log(`  ${mark} ${coll.padEnd(14)} ${String(n).padStart(6)} → ${actual}`);
  }
  return ok;
}

async function confirmTarget() {
  if (skipConfirm) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\nSe va a escribir en el proyecto "${projectId}". Escribe el id del proyecto para continuar: `);
  rl.close();
  if (answer.trim() !== projectId) fail('Cancelado: el id no coincide.');
}

// ── Principal ──────────────────────────────────────────────────
async function main() {
  let cache;
  let sourceLabel;
  if (inputPath) {
    const normalized = normalizeSource(JSON.parse(readFileSync(resolve(inputPath), 'utf8')));
    cache = normalized.cache;
    sourceLabel = 'archivo: ' + inputPath;
    console.log(`Fuente: ${inputPath}\nFormato: ${normalized.format}`);
  }
  if (credentialsPath) await initFirestore();
  if (fromFirestore) {
    const snap = await db.collection('state').doc('main').get();
    if (!snap.exists) fail(`No existe state/main en el proyecto "${projectId}".`);
    cache = snap.data();
    sourceLabel = 'state/main';
    console.log(`Fuente: state/main del proyecto "${projectId}"`);
  }

  printReport(analyze(cache), cache);
  if (dryRun) {
    console.log('\n--dry-run: no se escribió nada.\n');
    return;
  }

  console.log(`\nProyecto destino: ${projectId}`);
  const counts = {};
  for (const coll of TARGET_COLLECTIONS) counts[coll] = await countDocs(coll);
  const existing = Object.values(counts).reduce((a, b) => a + b, 0);
  if (existing && !reset) {
    console.log('Colecciones con datos:', counts);
    fail('El destino ya tiene datos en las colecciones nuevas. Vuelve a correr con --reset para reemplazarlos (state/main no se toca).');
  }

  await confirmTarget();
  if (reset && existing) await resetTargets();

  const ok = await migrate(cache, sourceLabel);
  console.log(ok
    ? '\n✔ Migración completa. state/main quedó intacto.\n'
    : '\n✖ Los conteos no coinciden. Revisa los avisos; state/main quedó intacto.\n');
  if (!ok) process.exit(1);
}

main().catch(err => fail(err.stack || err.message || String(err)));
