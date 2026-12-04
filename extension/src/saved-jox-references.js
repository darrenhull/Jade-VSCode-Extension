'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { createSavedClassCache, identifier, readClass, savedSchemaDirectory } = require('./selected-jox-class');
const { savedMethodDeclaration, findDirectSavedCalls, resolveSavedDirectCall } = require('./saved-jox-direct-calls');
const { findSavedInterfaceCalls, resolveSavedInterfaceCall } = require('./saved-jox-interface-definition');
const { savedJoxLocation, scanSavedJoxTypes } = require('./saved-jox-navigation-search');

const MAX_RESULTS = 250;

function savedJoxSourceHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function findSavedJoxReferences(project, target, { includeDeclaration = false, token, isCurrent = () => true } = {}) {
  const cancelled = () => token?.isCancellationRequested || !isCurrent();
  const cancelledResult = { locations: [], incomplete: true, cancelled: true };
  const noTarget = { locations: [], incomplete: true, reason: 'An exact saved method declaration is required to find confirmed references.' };
  if (cancelled()) return cancelledResult;
  if (!identifier(target?.origin?.schema) || !identifier(target?.origin?.name)) return noTarget;
  const directory = await savedSchemaDirectory(project.provider.root, project.provider.config);
  const origin = await readClass(directory, target.origin);
  if (cancelled()) return cancelledResult;
  const interfaceMethod = origin?.tag === 'JadeInterface';
  if (!origin || !interfaceMethod && origin.tag !== 'Class' ||
      path.relative(origin.file, target.origin.file) !== '' || origin.text !== target.origin.text) return noTarget;
  const expectedTag = interfaceMethod ? 'JadeInterfaceMethod' : 'JadeMethod';
  const method = origin.members.find(member => member.tag === expectedTag && member.kind === 'method' &&
    savedMethodDeclaration(origin.text, member)?.start === target.start);
  if (!method) return noTarget;

  const locations = [];
  if (includeDeclaration) locations.push({
    ...savedJoxLocation(origin, target.start, target.end), method: method.name,
    sourceHash: savedJoxSourceHash(origin.text), declaration: true
  });
  const cache = createSavedClassCache();
  const findCalls = interfaceMethod ? findSavedInterfaceCalls : findDirectSavedCalls;
  const scanned = await scanSavedJoxTypes(directory, {
    stop: () => cancelled() || locations.length >= MAX_RESULTS,
    async visit(type, stopped) {
      if (type.tag !== 'Class') return;
      let confirmed, sourceHash;
      for (const member of type.members) {
        if (stopped()) return;
        if (member.tag !== 'JadeMethod' || member.kind !== 'method') continue;
        for (const site of findCalls(type.text, member, method.name)) {
          if (stopped()) return;
          if (interfaceMethod && site.type !== origin.name) continue;
          if (confirmed === undefined) {
            const resolved = interfaceMethod ? await resolveSavedInterfaceCall(type, site, () => !stopped(), cache) :
              await resolveSavedDirectCall(type, method.name, () => !stopped(), cache);
            confirmed = Boolean(resolved && resolved.start === target.start && path.relative(resolved.origin.file, origin.file) === '');
          }
          if (!confirmed || stopped()) return;
          sourceHash ??= savedJoxSourceHash(type.text);
          locations.push({ ...savedJoxLocation(type, site.start, site.end), method: method.name, sourceHash });
        }
      }
    }
  });
  if (cancelled()) return cancelledResult;
  locations.sort((left, right) => left.origin.file.localeCompare(right.origin.file) || left.start - right.start);
  const reason = 'Only confirmed calls in saved JOX are shown. Other typed or dynamic calls may be missing.' +
    (scanned.incomplete ? ' Some saved files could not be searched within the available limits.' : '');
  return { locations, incomplete: true, reason };
}

module.exports = { findSavedJoxReferences, savedJoxSourceHash };
