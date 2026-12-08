// ==============================================================================
// ALPHA VALIDATOR (Syntax, Field Availability, Operator Compatibility, Limits)
// ==============================================================================

const fs = require('fs');
const path = require('path');

const METADATA_FILE = path.join(__dirname, 'brain_metadata.json');
const GROUP_KEYWORDS = new Set(['subindustry', 'industry', 'sector', 'market', 'country', 'exchange', 'true', 'false']);
const ALLOWED_NEUTRALIZATIONS = new Set(['SUBINDUSTRY', 'INDUSTRY', 'SECTOR', 'MARKET', 'NONE']);

// Fallback core fields & operators if offline unit-testing without CDP
const CORE_OPERATORS = [
  'ts_decay_linear', 'ts_mean', 'ts_sum', 'ts_delta', 'ts_rank', 'ts_zscore',
  'ts_std_dev', 'ts_backfill', 'ts_corr', 'ts_covariance', 'ts_av_diff',
  'rank', 'zscore', 'group_rank', 'group_zscore', 'group_neutralize',
  'vec_avg', 'vec_sum', 'abs', 'log', 'sign', 'sqrt', 'power', 'min', 'max', 'add', 'multiply', 'subtract', 'divide'
];

async function refreshMetadata(client, force = false) {
  if (!force && fs.existsSync(METADATA_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(METADATA_FILE, 'utf8'));
      const ageMs = Date.now() - new Date(cached.updatedAt || 0).getTime();
      if (ageMs < 6 * 3600 * 1000 && Object.keys(cached.fieldsByDataset || {}).length > 0) {
        return cached;
      }
    } catch (e) {}
  }

  let prev = { fieldsByDataset: {} };
  try {
    if (fs.existsSync(METADATA_FILE)) {
      prev = JSON.parse(fs.readFileSync(METADATA_FILE, 'utf8'));
    }
  } catch (e) {}

  const meta = await client.evaluate(`(async () => {
    const opsRes = await window.NF('/operators');
    const opsJson = opsRes.ok ? await opsRes.json() : [];
    const operators = (Array.isArray(opsJson) ? opsJson : (opsJson.results || [])).map(o => o.name);

    const datasets = [];
    for (let dsOff = 0; dsOff < 100; dsOff += 50) {
      const dsRes = await window.NF(\`/data-sets?instrumentType=EQUITY&region=USA&delay=1&universe=TOP3000&limit=50&offset=\${dsOff}\`);
      if (!dsRes.ok) break;
      const dsJson = await dsRes.json();
      const items = (dsJson.results || []).map(d => d.id).filter(Boolean);
      datasets.push(...items);
      if (items.length < 50) break;
    }

    const fieldsByDataset = {};
    const fieldTypes = {};
    for (const ds of datasets) {
      const collected = [];
      for (let offset = 0; offset < 300; offset += 50) {
        try {
          await window.sleep(200);
          let fr = await window.NF(\`/data-fields?instrumentType=EQUITY&region=USA&delay=1&universe=TOP3000&dataset.id=\${ds}&limit=50&offset=\${offset}\`);
          if (fr.status === 429) {
            await window.sleep(1500);
            fr = await window.NF(\`/data-fields?instrumentType=EQUITY&region=USA&delay=1&universe=TOP3000&dataset.id=\${ds}&limit=50&offset=\${offset}\`);
          }
          if (!fr.ok) break;
          const fj = await fr.json();
          const rawItems = fj.results || [];
          for (const x of rawItems) {
            if (x && x.id) {
              collected.push(x.id);
              if (x.type) fieldTypes[x.id] = x.type;
            }
          }
          if (rawItems.length < 50) break;
        } catch (e) { break; }
      }
      if (collected.length > 0) {
        fieldsByDataset[ds] = [...new Set(collected)];
      }
    }
    return { operators, datasets, fieldsByDataset, fieldTypes };
  })()`);

  const mergedFields = Object.assign({}, prev.fieldsByDataset || {});
  for (const [ds, list] of Object.entries(meta.fieldsByDataset || {})) {
    mergedFields[ds] = [...new Set([...(mergedFields[ds] || []), ...list])];
  }
  const mergedTypes = Object.assign({}, prev.fieldTypes || {}, meta.fieldTypes || {});

  const payload = {
    updatedAt: new Date().toISOString(),
    operators: (meta.operators && meta.operators.length) ? meta.operators : (prev.operators || CORE_OPERATORS),
    datasets: (meta.datasets && meta.datasets.length) ? meta.datasets : (prev.datasets || []),
    fieldsByDataset: mergedFields,
    fieldTypes: mergedTypes
  };
  fs.writeFileSync(METADATA_FILE, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

function loadCachedMetadata() {
  try {
    if (fs.existsSync(METADATA_FILE)) {
      return JSON.parse(fs.readFileSync(METADATA_FILE, 'utf8'));
    }
  } catch (e) {}
  return { operators: CORE_OPERATORS, datasets: [], fieldsByDataset: {} };
}

function checkBalancedParens(expr) {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function parseExpressionTokens(expr) {
  const operators = [];
  const identifiers = [];
  // Match function calls: ident(
  const funcRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g;
  let m;
  while ((m = funcRegex.exec(expr)) !== null) {
    operators.push(m[1]);
  }
  // Match all identifiers not immediately followed by '(' or '='
  const idRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\b(?!\s*\()(?!=)/g;
  while ((m = idRegex.exec(expr)) !== null) {
    const tok = m[1];
    if (!GROUP_KEYWORDS.has(tok.toLowerCase()) && !operators.includes(tok)) {
      identifiers.push(tok);
    }
  }
  return {
    operators,
    uniqueOperators: [...new Set(operators)],
    fields: [...new Set(identifiers)]
  };
}

function validateAlpha(expr, settings = {}, metadata = null, db = null) {
  const errors = [];
  const clean = String(expr || '').trim();
  const meta = metadata || loadCachedMetadata();
  const allowedOps = new Set(meta.operators && meta.operators.length ? meta.operators : CORE_OPERATORS);

  // Build known field set if metadata has fields
  const knownFields = new Set();
  for (const list of Object.values(meta.fieldsByDataset || {})) {
    for (const f of list) knownFields.add(f);
  }

  if (!clean) {
    errors.push('Empty expression');
    return { valid: false, errors, fields: [], operators: [] };
  }
  if (!checkBalancedParens(clean)) {
    errors.push('Unbalanced parentheses');
  }
  if (/\(\s*\)/.test(clean)) {
    errors.push('Empty function call ()');
  }

  const region = settings.region || 'USA';
  const neut = settings.neutralization || 'INDUSTRY';
  if (region !== 'USA') {
    errors.push(`Region ${region} unavailable for Challenge tier (USA only)`);
  }
  if (!ALLOWED_NEUTRALIZATIONS.has(neut)) {
    errors.push(`Neutralization ${neut} unavailable`);
  }

  const { operators, fields } = parseExpressionTokens(clean);

  // Operator compatibility & count check (arith ops + function ops)
  const arithOps = (clean.match(/[+\-*/]/g) || []).length;
  const totalOps = operators.length + arithOps;
  for (const op of operators) {
    if (!allowedOps.has(op)) {
      errors.push(`Unsupported/unknown operator: ${op}`);
    }
  }
  if (operators.length > 8) {
    errors.push(`Too many function operators (${operators.length} > 8)`);
  }

  // Field availability & count check
  if (fields.length === 0) {
    errors.push('No data fields detected');
  }
  if (fields.length > 4) {
    errors.push(`Too many data fields (${fields.length} > 4)`);
  }
  if (knownFields.size > 0) {
    const fTypes = meta.fieldTypes || {};
    for (const f of fields) {
      if (!knownFields.has(f)) {
        errors.push(`Unavailable/unknown field for USA TOP3000: ${f}`);
      } else if (fTypes[f] && fTypes[f] !== 'MATRIX' && !clean.includes(`vec_avg(${f})`) && !clean.includes(`vec_sum(${f})`)) {
        errors.push(`Non-MATRIX field (${fTypes[f]}) requires vector/group handling: ${f}`);
      } else if (/_curcd$|_datadate$|_fyr$/i.test(f)) {
        errors.push(`Metadata/non-numeric field rejected: ${f}`);
      }
    }
  }

  // Duplicate check against DB
  if (db && db.hasExpression(clean, settings)) {
    errors.push('Duplicate expression already exists in database/account');
  }

  return {
    valid: errors.length === 0,
    errors,
    fields,
    operators,
    totalOps
  };
}

module.exports = {
  refreshMetadata,
  loadCachedMetadata,
  validateAlpha,
  parseExpressionTokens,
  METADATA_FILE
};
