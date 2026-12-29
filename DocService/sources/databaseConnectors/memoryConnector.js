/**
 * SPDX-FileCopyrightText: Euro-Office contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const config = require('config');
const connectorUtilities = require('./connectorUtilities');
const configSql = config.get('services.CoAuthoring.sql');
const cfgTableResult = configSql.get('tableResult');
const cfgTableChanges = configSql.get('tableChanges');

// In-memory tables keyed by `${tenant}\0${id}`
const taskResultMap = new Map();
const docChangesMap = new Map();
const lockChains = new Map();

function makeKey(tenant, id) {
  return `${tenant ?? ''}\0${id ?? ''}`;
}

function cloneRow(row) {
  if (!row) return row;
  return {
    ...row,
    last_open_date: row.last_open_date instanceof Date ? new Date(row.last_open_date.getTime()) : row.last_open_date
  };
}

function addSqlParameter(value, values) {
  values.push(value);
  return `$${values.length}`;
}

function concatParams(val1, val2) {
  return `COALESCE(${val1}, '') || COALESCE(${val2}, '')`;
}

function getNotEmptyCondition(col) {
  return `${col} <> ''`;
}

function getAdditionalCondition(parameter) {
  return `additional=${parameter}`;
}

function getOwnershipCheck(table, where) {
  return `SELECT 1 FROM ${table} WHERE ${where}`;
}

function resolveParam(expr, values) {
  const trimmed = expr.trim();
  const m = /^\$(\d+)$/.exec(trimmed);
  if (m) {
    return values[parseInt(m[1], 10) - 1];
  }
  if (trimmed === "''") return '';
  if (trimmed === 'NULL' || trimmed === 'null') return null;
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  if (/^'.*'$/.test(trimmed)) return trimmed.slice(1, -1);
  return trimmed;
}

function matchesWhere(row, whereClause, values) {
  if (!whereClause || !whereClause.trim()) return true;
  // Split top-level AND clauses (safe for our generated SQL conditions)
  const parts = whereClause.split(/\s+AND\s+/i);
  for (const raw of parts) {
    const cond = raw.trim();
    if (!cond) continue;
    if (cond.startsWith('EXISTS(') || cond.startsWith('NOT EXISTS(')) {
      const isNot = cond.startsWith('NOT ');
      const hasChanges = (docChangesMap.get(makeKey(row.tenant, row.id)) || []).length > 0;
      if (isNot && hasChanges) return false;
      if (!isNot && !hasChanges) return false;
      continue;
    }
    let m;
    if ((m = /^(\w+)\s*<>\s*''$/i.exec(cond))) {
      const val = row[m[1]];
      if (!val || val === '') return false;
    } else if ((m = /^(\w+)\s*<=\s*(.+)$/i.exec(cond))) {
      const lhs = row[m[1]];
      const rhs = resolveParam(m[2], values);
      const lhsMs = lhs instanceof Date ? lhs.getTime() : new Date(lhs).getTime();
      const rhsMs = rhs instanceof Date ? rhs.getTime() : new Date(rhs).getTime();
      if (!(lhsMs <= rhsMs)) return false;
    } else if ((m = /^(\w+)\s*>=\s*(.+)$/i.exec(cond))) {
      const lhs = row[m[1]];
      const rhs = resolveParam(m[2], values);
      if (!(lhs >= rhs)) return false;
    } else if ((m = /^(\w+)\s*>\s*(.+)$/i.exec(cond))) {
      const lhs = row[m[1]];
      const rhs = resolveParam(m[2], values);
      const lhsVal = lhs instanceof Date ? lhs.getTime() : lhs;
      const rhsVal = rhs instanceof Date ? rhs.getTime() : rhs;
      if (!(lhsVal > rhsVal)) return false;
    } else if ((m = /^(\w+)\s+IS\s+NULL$/i.exec(cond))) {
      if (row[m[1]] !== null && row[m[1]] !== undefined) return false;
    } else if ((m = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(cond))) {
      if (row[m[1]] === null || row[m[1]] === undefined) return false;
    } else if ((m = /^(\w+)\s*=\s*(.+)$/.exec(cond))) {
      const lhs = row[m[1]];
      const rhs = resolveParam(m[2], values);
      if (lhs !== rhs) return false;
    }
  }
  return true;
}

function applySet(row, setClause, values) {
  // Split SET assignments by ', ' outside parentheses
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < setClause.length; i++) {
    const ch = setClause[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(setClause.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(setClause.slice(start));

  for (const raw of parts) {
    const assign = raw.trim();
    if (!assign) continue;
    const eqIdx = assign.indexOf('=');
    if (eqIdx === -1) continue;
    const col = assign.slice(0, eqIdx).trim();
    const rhs = assign.slice(eqIdx + 1).trim();

    const concatMatch = /^COALESCE\(\s*(\w+)\s*,\s*''\s*\)\s*\|\|\s*COALESCE\(\s*(\$\d+)\s*,\s*''\s*\)$/i.exec(rhs);
    if (concatMatch) {
      const existing = row[concatMatch[1]] || '';
      const append = resolveParam(concatMatch[2], values) || '';
      row[col] = `${existing}${append}`;
    } else {
      row[col] = resolveParam(rhs, values);
    }
  }
}

function sqlQuery(ctx, sqlCommand, callback, _isTransaction, _isReturnResult, values = []) {
  const sql = sqlCommand.trim().replace(/;$/, '').trim();
  try {
    if (/^SELECT\s+1$/i.test(sql)) {
      return callback(null, [{'?column?': 1}]);
    }

    if (/^SELECT\s+column_name\s+as\s+"column_name"\s+FROM\s+information_schema\.COLUMNS/i.test(sql)) {
      const tableName = values[0];
      const cols = tableName === cfgTableChanges
        ? ['tenant', 'id', 'change_id', 'user_id', 'user_id_original', 'user_name', 'change_data', 'change_date']
        : [
            'tenant', 'id', 'status', 'status_info', 'last_open_date', 'created_at',
            'user_index', 'change_id', 'callback', 'baseurl', 'password', 'additional'
          ];
      return callback(null, cols.map(column_name => ({column_name})));
    }

    // SELECT MAX(change_id) as change_id FROM doc_changes WHERE ...
    let m = /^SELECT\s+MAX\(change_id\)\s+as\s+change_id\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/i.exec(sql);
    if (m) {
      const tenant = values[0];
      const id = values[1];
      const changes = docChangesMap.get(makeKey(tenant, id)) || [];
      let maxId = null;
      for (const c of changes) {
        if (maxId === null || c.change_id > maxId) maxId = c.change_id;
      }
      return callback(null, [{change_id: maxId}]);
    }

    // SELECT DISTINCT t1.tenant, t1.id FROM doc_changes t1 LEFT JOIN task_result t2 ...
    if (/^SELECT\s+DISTINCT\s+t1\.tenant,\s*t1\.id\s+FROM/i.test(sql)) {
      const out = [];
      for (const [k, changes] of docChangesMap.entries()) {
        if (!changes.length) continue;
        const tr = taskResultMap.get(k);
        if (tr && tr.callback === '') {
          out.push({tenant: tr.tenant, id: tr.id});
        }
      }
      return callback(null, out);
    }

    // SELECT COUNT(id) AS count FROM task_result WHERE ...
    m = /^SELECT\s+COUNT\(id\)\s+AS\s+count\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/i.exec(sql);
    if (m) {
      let count = 0;
      for (const row of taskResultMap.values()) {
        if (matchesWhere(row, m[2], values)) count++;
      }
      return callback(null, [{count: String(count)}]);
    }

    // SELECT * FROM doc_changes WHERE ... ORDER BY change_id ASC
    m = /^SELECT\s+\*\s+FROM\s+(\w+)\s+WHERE\s+(.+?)(?:\s+ORDER\s+BY\s+change_id\s+ASC)?(?:\s+LIMIT\s+(\$\d+|\d+))?$/i.exec(sql);
    if (m) {
      const table = m[1];
      const whereClause = m[2];
      const limit = m[3] ? Number(resolveParam(m[3], values)) : Infinity;

      if (table === cfgTableChanges) {
        const tenant = values[0];
        const id = values[1];
        const changes = (docChangesMap.get(makeKey(tenant, id)) || [])
          .filter(c => matchesWhere(c, whereClause, values))
          .sort((a, b) => a.change_id - b.change_id)
          .slice(0, limit)
          .map(cloneRow);
        return callback(null, changes);
      }

      if (table === cfgTableResult) {
        const out = [];
        for (const row of taskResultMap.values()) {
          if (matchesWhere(row, whereClause, values)) {
            out.push(cloneRow(row));
            if (out.length >= limit) break;
          }
        }
        return callback(null, out);
      }
    }

    // INSERT INTO task_result (...) VALUES (...)
    m = /^INSERT\s+INTO\s+(\w+)\s*\(([^)]+)\)\s+VALUES\s*\(([^)]+)\)$/i.exec(sql);
    if (m && m[1] === cfgTableResult) {
      const cols = m[2].split(',').map(s => s.trim());
      const vals = m[3].split(',').map(s => resolveParam(s, values));
      const row = {
        tenant: '',
        id: '',
        status: 0,
        status_info: 0,
        last_open_date: new Date(),
        user_index: 0,
        change_id: 0,
        callback: '',
        baseurl: '',
        password: null,
        additional: null
      };
      cols.forEach((c, idx) => {
        row[c] = vals[idx];
      });
      const k = makeKey(row.tenant, row.id);
      if (taskResultMap.has(k)) {
        return callback(new Error(`duplicate key value violates unique constraint "${cfgTableResult}_pkey"`));
      }
      taskResultMap.set(k, row);
      const res = [];
      res.affectedRows = 1;
      return callback(null, res);
    }

    // UPDATE task_result SET ... WHERE ...
    m = /^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/i.exec(sql);
    if (m && m[1] === cfgTableResult) {
      const setClause = m[2];
      const whereClause = m[3];
      let affected = 0;
      for (const row of taskResultMap.values()) {
        if (matchesWhere(row, whereClause, values)) {
          applySet(row, setClause, values);
          affected++;
        }
      }
      const res = [];
      res.affectedRows = affected;
      return callback(null, res);
    }

    // DELETE FROM task_result WHERE ...
    m = /^DELETE\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/i.exec(sql);
    if (m) {
      const table = m[1];
      const whereClause = m[2];
      let affected = 0;
      if (table === cfgTableResult) {
        for (const [k, row] of taskResultMap.entries()) {
          if (matchesWhere(row, whereClause, values)) {
            taskResultMap.delete(k);
            affected++;
          }
        }
      } else if (table === cfgTableChanges) {
        const tenant = values[0];
        const id = values[1];
        const k = makeKey(tenant, id);
        const existing = docChangesMap.get(k) || [];
        const kept = existing.filter(c => {
          if (matchesWhere(c, whereClause, values)) {
            affected++;
            return false;
          }
          return true;
        });
        if (kept.length) docChangesMap.set(k, kept);
        else docChangesMap.delete(k);
      }
      const res = [];
      res.affectedRows = affected;
      return callback(null, res);
    }

    ctx?.logger?.warn?.('memoryConnector: unhandled SQL query: %s', sql);
    return callback(null, []);
  } catch (err) {
    return callback(err);
  }
}

function upsert(ctx, task) {
  task.completeDefaults();
  const k = makeKey(task.tenant, task.key);
  const existing = taskResultMap.get(k);
  const now = new Date();
  if (!existing) {
    let cbInsert = '';
    if (task.callback) {
      const userCallback = new connectorUtilities.UserCallback();
      userCallback.fromValues(task.userIndex, task.callback);
      cbInsert = userCallback.toSQLInsert();
    }
    taskResultMap.set(k, {
      tenant: task.tenant,
      id: task.key,
      status: task.status,
      status_info: task.statusInfo,
      last_open_date: now,
      created_at: now,
      user_index: task.userIndex,
      change_id: task.changeId,
      callback: cbInsert,
      baseurl: task.baseurl || '',
      password: task.password ?? null,
      additional: task.additional ?? null
    });
    const res = [{userindex: task.userIndex}];
    res.affectedRows = 1;
    return Promise.resolve(res);
  }

  existing.last_open_date = now;
  existing.user_index += 1;
  if (task.callback) {
    const entry = `{"userIndex":${existing.user_index},"callback":${JSON.stringify(task.callback)}}`;
    existing.callback = existing.callback
      ? `${existing.callback}${connectorUtilities.UserCallback.prototype.delimiter}${entry}`
      : entry;
  }
  if (task.baseurl) {
    existing.baseurl = task.baseurl;
  }
  if (task.password) {
    existing.password = task.password;
  }
  if (task.additional) {
    existing.additional = (existing.additional || '') + task.additional;
  }
  const res = [{userindex: existing.user_index}];
  res.affectedRows = 1;
  return Promise.resolve(res);
}

function insertChanges(ctx, _table, startIndex, objChanges, docId, index, user, callback) {
  const k = makeKey(ctx.tenant, docId);
  const list = docChangesMap.get(k) || [];
  let changeIndex = index;
  for (let i = startIndex; i < objChanges.length; i++) {
    const ch = objChanges[i];
    list.push({
      tenant: ctx.tenant,
      id: docId,
      change_id: changeIndex++,
      user_id: user.id,
      user_id_original: user.idOriginal,
      user_name: user.username ?? user.name ?? '',
      change_data: ch.change ?? ch.change_data ?? '',
      change_date: new Date(ch.time ?? ch.change_date ?? Date.now())
    });
  }
  docChangesMap.set(k, list);
  const res = [];
  res.affectedRows = objChanges.length - startIndex;
  return callback(null, res, true);
}

async function deleteChangesIf(ctx, docId, sqlCommand, values) {
  const k = makeKey(ctx.tenant, docId);
  // Look for the ownership check subquery condition if present, otherwise evaluate full values
  const tr = taskResultMap.get(k);
  const subMatch = /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+\w+\s+WHERE\s+(.+?)\s*\)/i.exec(sqlCommand);
  if (subMatch) {
    if (!tr || !matchesWhere(tr, subMatch[1], values)) {
      const res = [];
      res.affectedRows = 0;
      return res;
    }
  }
  const existing = docChangesMap.get(k) || [];
  let affected = 0;
  const cleaned = sqlCommand.trim().replace(/;$/, '').replace(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+\w+\s+WHERE\s+.+?\)\s*(?:AND\s+)?/i, '');
  const whereMatch = /^DELETE\s+FROM\s+\w+\s+WHERE\s+(.+)$/i.exec(cleaned);
  const baseWhere = whereMatch ? whereMatch[1] : '';
  const kept = existing.filter(c => {
    if (!baseWhere || matchesWhere(c, baseWhere, values)) {
      affected++;
      return false;
    }
    return true;
  });
  if (kept.length) docChangesMap.set(k, kept);
  else docChangesMap.delete(k);
  const res = [];
  res.affectedRows = affected;
  return res;
}

async function withTaskResultLock(ctx, docId, maskInfo, action) {
  const k = makeKey(ctx.tenant, docId);
  const prev = lockChains.get(k) || Promise.resolve();
  let release;
  const next = new Promise(resolve => {
    release = resolve;
  });
  lockChains.set(k, prev.then(() => next));
  await prev;
  try {
    const row = taskResultMap.get(k);
    const owned = !!(row && matchesWhere(row, maskInfo.sql, maskInfo.values));
    if (!owned) {
      return false;
    }
    await action(cloneRow(row));
    return true;
  } finally {
    release();
    if (lockChains.get(k) === next) {
      lockChains.delete(k);
    }
  }
}

function closePool() {
  taskResultMap.clear();
  docChangesMap.clear();
  return Promise.resolve();
}

module.exports = {
  sqlQuery,
  closePool,
  addSqlParameter,
  concatParams,
  upsert,
  insertChanges,
  deleteChangesIf,
  getNotEmptyCondition,
  getAdditionalCondition,
  getOwnershipCheck,
  withTaskResultLock
};
