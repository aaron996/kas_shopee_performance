// Đổi app sang project Supabase khác: node scripts/switch-supabase-project.mjs <ref mới> <anon key mới> [--dry-run]
// Sửa ref và anon key ở mọi nơi đang ghi cứng (client, CSP trong vercel.json, Apps Script, test).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const [ref, anonKey, flag] = process.argv.slice(2);
const claims = key => JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
if (!/^[a-z]{20}$/.test(ref || '') || !anonKey) throw new Error('Usage: <ref> <anon key> [--dry-run]');
// Chặn dán nhầm service role key vào mã nguồn.
if (anonKey.startsWith('eyJ')) {
  const c = claims(anonKey);
  if (c.role !== 'anon' || c.ref !== ref) throw new Error('Key must be the anon key of the new project');
} else if (!anonKey.startsWith('sb_publishable_')) throw new Error('Key must be an anon or publishable key');

const client = readFileSync('src/utils/supabaseClient.js', 'utf8');
const oldRef = client.match(/https:\/\/([a-z]{20})\.supabase\.co/)[1];
const oldKey = client.match(/SUPABASE_ANON_KEY = '([^']+)'/)[1];
const files = ['vercel.json', 'src/utils/supabaseClient.js', 'src/utils/truckTextureCsp.test.mjs',
  ...readdirSync('scripts/apps-script').filter(f => f.endsWith('.gs')).map(f => `scripts/apps-script/${f}`)];
for (const file of files) {
  const before = readFileSync(file, 'utf8');
  const after = before.replaceAll(oldKey, anonKey).replaceAll(oldRef, ref);
  if (after === before) continue;
  if (flag !== '--dry-run') writeFileSync(file, after);
  console.log(file);
}
