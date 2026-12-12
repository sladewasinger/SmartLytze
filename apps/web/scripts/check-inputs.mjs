import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(WEB_ROOT, 'src');

function collectFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const RULES = [
  {
    name: 'no-input-type-number',
    pattern: /type\s*=\s*(?:\{\s*)?['"]number['"](?:\s*\})?/,
    message: 'Use <NumberInput /> instead of <input type="number"> so users can always clear fields to empty.',
  },
  {
    name: 'no-fallback-or-on-numeric-change',
    pattern: /(?:Number|parseFloat|Number\.parseFloat|parseInt|Number\.parseInt)\(\s*e\.target\.value\s*\)\s*\|\|/,
    message: 'Never use `|| fallback` when parsing e.target.value; use <NumberInput /> instead.',
  },
];

const violations = [];
const files = collectFiles(SRC_DIR);

for (const filePath of files) {
  const rel = path.relative(WEB_ROOT, filePath).replace(/\\/g, '/');
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      if (rule.pattern.test(line)) {
        violations.push(`${rel}:${idx + 1} [${rule.name}] ${rule.message}`);
      }
    }
  });
}

const numberInputPath = path.join(SRC_DIR, 'components', 'NumberInput.tsx');
const numberInputSrc = fs.readFileSync(numberInputPath, 'utf8');
if (!/type\s*=\s*["']text["']/.test(numberInputSrc)) {
  violations.push('src/components/NumberInput.tsx [number-input-contract] NumberInput must render <input type="text">.');
}
if (!numberInputSrc.includes('parseNumericInput')) {
  violations.push('src/components/NumberInput.tsx [number-input-contract] NumberInput must parse using parseNumericInput.');
}

if (violations.length > 0) {
  console.error('Numeric input lint failed:\n' + violations.map((v) => `  - ${v}`).join('\n'));
  process.exit(1);
}

console.log(`Numeric input lint OK (${files.length} files checked).`);
