'use strict';
const { loadSavedSuperclasses } = require('./selected-jox-class');

const MAX_CLASSES = 256, MAX_PAGES = 512, MAX_MEMBERS = 10000, PAGE_SIZE = 100;
const supportedKinds = new Set(['property', 'reference', 'method', 'typeMethod', 'constant']);

function invalid(detail) {
  return Error('Working class hierarchy ' + detail + '.');
}

function identity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0');
}

function declaringClass(entry) {
  return entry.declaringOid
    ? { ...entry, schema: entry.declaringSchema, name: entry.declaringName }
    : entry;
}

function directory(response, selected) {
  if (response?.hierarchyVersion !== 1 || response.readOnly !== true ||
      !identity(response.connectionEpoch) || !identity(response.snapshotId) ||
      !Array.isArray(response.classes) || !response.classes.length || response.classes.length > MAX_CLASSES)
    throw invalid('returned an invalid directory');
  const oids = new Set(), qualified = new Set();
  for (const [i, entry] of response.classes.entries()) {
    if (!identity(entry?.oid) || !identity(entry.schema) || !identity(entry.name) || typeof entry.system !== 'boolean' ||
        ([entry.declaringOid, entry.declaringSchema, entry.declaringName].some(value => value !== undefined) &&
          ![entry.declaringOid, entry.declaringSchema, entry.declaringName].every(identity)))
      throw invalid('contains an invalid class identity');
    const name = JSON.stringify([entry.schema, entry.name]);
    if (oids.has(entry.oid) || qualified.has(name) ||
        (i > 0 && response.classes[i - 1].superclassOid !== entry.oid))
      throw invalid('contains an ambiguous or incomplete class chain');
    oids.add(entry.oid);
    qualified.add(name);
  }
  if (response.classes.at(-1).superclassOid)
    throw invalid('omitted the end of the class chain');
  const first = response.classes[0];
  if (first.schema !== selected.schema || first.name !== selected.name)
    throw invalid('does not identify the selected saved class');
  return response.classes.map(entry => ({ ...entry,
    declared: declaringClass(entry) }));
}

function sameDirectory(base, response) {
  return response?.hierarchyVersion === 1 && response.readOnly === true &&
    response.connectionEpoch === base.connectionEpoch && response.snapshotId === base.snapshotId &&
    JSON.stringify(response.classes) === JSON.stringify(base.classes);
}

async function workingMembers(owner, initial, loadPage, budget) {
  const seen = new Set(), members = [];
  let offset = 0, total;
  do {
    if (++budget.pages > MAX_PAGES) throw invalid('exceeded its page limit');
    const response = await loadPage({ ownerOid: owner.oid, offset, limit: PAGE_SIZE });
    if (!sameDirectory(initial, response)) throw invalid('changed while reading an ancestor');
    const page = response.members;
    if (page?.ownerOid !== owner.oid || page.offset !== offset || page.limit !== PAGE_SIZE ||
        !Number.isSafeInteger(page.total) || page.total < offset ||
        !Array.isArray(page.rows) || page.rows.length !== Math.min(PAGE_SIZE, page.total - offset) ||
        (total !== undefined && page.total !== total))
      throw invalid('returned an invalid ancestor member page');
    total = page.total;
    if (budget.members + total > MAX_MEMBERS) throw invalid('exceeded its member limit');
    for (const row of page.rows) {
      if (row?.ownerOid !== owner.oid || row.ownerSchema !== owner.schema || row.ownerName !== owner.name ||
          row.system !== owner.system || !identity(row.oid) || !identity(row.name) || !supportedKinds.has(row.kind) ||
          !identity(row.access) || (row.subAccess !== undefined && !identity(row.subAccess)) ||
          (row.type !== undefined && !identity(row.type)) || seen.has(row.oid))
        throw invalid('returned a member with invalid ownership or metadata');
      seen.add(row.oid);
      const id = JSON.stringify(['working', owner.oid, row.oid]);
      members.push({ id, name: row.name, kind: row.kind, access: row.access, subAccess: row.subAccess,
        schema: owner.schema, owner: owner.name, ownerOid: owner.oid, system: owner.system, workingOnly: true,
        detail: [row.type, row.access, 'Working database'].filter(Boolean).join(' · ') });
    }
    offset += page.rows.length;
    if (page.nextOffset !== (offset < total ? offset : null))
      throw invalid('returned an invalid member continuation');
  } while (offset < total);
  budget.members += members.length;
  return members;
}

async function loadWorkingDirectory(selected, loadPage, working) {
  if (loadPage.isCurrent?.() === false) throw invalid('snapshot is stale');
  const key = loadPage.cacheKey ?? loadPage;
  if (working.key !== key) {
    working.key = key;
    working.initial = undefined;
    working.owners = new Map();
    working.budget = { pages: 0, members: 0 };
  }
  const base = working;
  const owners = base.owners, budget = base.budget;
  const pending = base.initial ??= loadPage({ offset: 0, limit: PAGE_SIZE });
  let initial;
  try { initial = await pending; }
  catch (error) {
    if (working.initial === pending) working.initial = undefined;
    throw error;
  }
  if (loadPage.isCurrent?.() === false) throw invalid('snapshot changed while reading its class identity');
  return { initial, deployed: directory(initial, selected), owners, budget };
}

async function loadWorkingDeclaringIdentity(selected, loadPage, working) {
  const { deployed } = await loadWorkingDirectory(selected, loadPage, working);
  const { schema, name } = deployed[0].declared;
  return { schema, name };
}

async function loadWorkingClassHierarchy(snapshot, loadPage, { working = {}, saved, selected = snapshot } = {}) {
  const { initial, deployed, owners, budget } = await loadWorkingDirectory(selected, loadPage, working);
  const resolved = await loadSavedSuperclasses(snapshot, deployed, saved);
  for (const owner of resolved.classes) {
    if (!owner.workingOnly) continue;
    let operation = owners.get(owner.oid);
    if (!operation) {
      operation = workingMembers(owner, initial, loadPage, budget);
      owners.set(owner.oid, operation);
    }
    try { owner.members = await operation; }
    catch (error) {
      if (owners.get(owner.oid) === operation) owners.delete(owner.oid);
      throw error;
    }
  }
  if (loadPage.isCurrent?.() === false) throw invalid('snapshot changed while reading an ancestor');
  return { ...resolved, deployed };
}

module.exports = { loadWorkingClassHierarchy, loadWorkingDeclaringIdentity };
