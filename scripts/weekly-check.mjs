// Weekly health check (BudgetSelfcheck task, Mon 09:03). No AI, no git, read-only.
//  1. node scripts/verify-data-integrity.mjs -> parse "Summary: N FAIL, M WARN"
//  2. newest backups/budget-*.json.gz must be < 50h old (if not: runs the backup task first, alerts only if that fails)
// The DB-side checks (pool-vs-bank snapshot, stale balances, sync health, LLM liveness) moved to the
// server: src/lib/weeklyCheck.ts, run from the cron route. This laptop script keeps only what needs
// the laptop (integrity verify, backup file age); if this task dies, the server check carries on.
// Silent when OK. On problems: Ukrainian Telegram message to every household-1 user with a
// telegramId (bot token = TELEGRAM_BOT_TOKEN from .env, same as src/lib/telegramBot.ts).
// WEEKLY_CHECK_TEST=1 forces the alert path with a "Тест:" prefix. Exit 1 on real problems.
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync, mkdirSync, appendFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
try { process.loadEnvFile('.env'); } catch { /* handled below via missing token */ }

const test = process.env.WEEKLY_CHECK_TEST === '1';
const logDir = join(root, '.claude', 'logs');
mkdirSync(logDir, { recursive: true });
const d = new Date(), p = (n) => String(n).padStart(2, '0');
const logFile = join(logDir, `weekly-check-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.log`);
const log = (s) => { console.log(s); appendFileSync(logFile, `[${d.toISOString()}] ${s}\n`); };

const problems = [];
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// 1. data integrity
const v = spawnSync(process.execPath, ['scripts/verify-data-integrity.mjs'], { encoding: 'utf8', timeout: 5 * 60_000 });
const out = strip((v.stdout ?? '') + (v.stderr ?? ''));
const m = out.match(/Summary: (\d+) FAIL, (\d+) WARN/);
if (!m) {
  problems.push(`verify-data-integrity впав (код ${v.status ?? v.signal}):\n${out.trim().split('\n').slice(-5).join('\n')}`);
} else {
  log(`verify: ${m[1]} FAIL, ${m[2]} WARN`);
  if (+m[1] > 0) problems.push(`Перевірка цілісності даних: ${m[1]} FAIL:\n${out.split('\n').filter((l) => l.includes('FAIL')).slice(0, 5).join('\n')}`);
}

// 2. backup freshness
const bdir = join(root, 'backups');
const backupAgeH = () => {
  let newest = 0;
  try {
    for (const f of readdirSync(bdir)) if (/^budget-.*\.json\.gz$/.test(f)) newest = Math.max(newest, statSync(join(bdir, f)).mtimeMs);
  } catch { /* no dir -> stale */ }
  return newest ? (Date.now() - newest) / 3.6e6 : Infinity;
};
let ageH = backupAgeH();
if (ageH >= 50) {
  // After the laptop was off, both tasks catch up in the same second and the old file looks stale
  // (false alerts 2026-12-20, 2026-12-30). Run the backup task (no-op if already running) and wait.
  log(`backup age: ${ageH.toFixed(1)}h, running BudgetDbBackup`);
  spawnSync('schtasks', ['/run', '/tn', 'BudgetDbBackup']);
  for (let i = 0; i < 36 && ageH >= 50; i++) { await new Promise((r) => setTimeout(r, 5000)); ageH = backupAgeH(); }
}
log(`backup age: ${ageH === Infinity ? 'none' : ageH.toFixed(1) + 'h'}`);
if (ageH >= 50) problems.push(ageH === Infinity ? 'Бекапів немає, і новий зробити не вдалося.' : `Бекап застарілий: ${Math.round(ageH)} год (ліміт 50), і новий зробити не вдалося.`);

const prisma = new PrismaClient(); // alert delivery + NotificationLog only

// 4. alert
let code = 0;
if (test) problems.unshift('Тест: щотижнева перевірка налаштована (це одноразове тестове повідомлення).');
if (problems.length) {
  const text = (test ? '' : 'Бюджет, щотижнева перевірка:\n') + problems.join('\n\n');
  log(`PROBLEMS:\n${text}`);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { log('TELEGRAM_BOT_TOKEN не задано в .env: повідомлення не надіслано.'); code = 1; }
  else {
    try {
      const users = await prisma.user.findMany({ where: { householdId: 1, telegramId: { not: null } }, select: { telegramId: true } });
      for (const u of users) {
        const body = text.slice(0, 3500);
        let ok = false, error = null;
        try {
          const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: u.telegramId, text: body }),
          });
          ok = r.ok;
          if (!ok) error = `${r.status} ${await r.text().catch(() => '')}`;
          log(`telegram ${u.telegramId}: ${r.status}`);
        } catch (e) { error = e.message; log(`telegram send failed: ${e.message}`); }
        if (!ok) code = 1;
        // NotificationLog: the Bot API can't read back sent messages. Best-effort, never blocks the alert.
        await prisma.notificationLog.create({ data: { householdId: 1, chatId: String(u.telegramId), kind: 'weekly-check', text: body, ok, error: error?.split(token).join('***').slice(0, 300) ?? null } }).catch((e) => log(`notificationLog write failed: ${e.message}`));
      }
      if (!users.length) { log('немає отримувачів з telegramId'); code = 1; }
    } catch (e) { log(`telegram send failed: ${e.message}`); code = 1; }
  }
  if (!test) code = 1;
} else log('OK');
await prisma.$disconnect();

// keep 10 logs
const logs = readdirSync(logDir).filter((f) => /^weekly-check-.*\.log$/.test(f)).sort().reverse();
for (const f of logs.slice(10)) unlinkSync(join(logDir, f));
process.exit(code);
