'use strict';
const path = require('node:path');
const { savedJoxMethodDefinition } = require('./saved-jox-method-definition');
const { findSavedJoxImplementations } = require('./saved-jox-implementations');
const { findSavedJoxReferences, savedJoxSourceHash } = require('./saved-jox-references');

const searches = {
  references: { title: 'Find All References', label: 'reference', find: findSavedJoxReferences },
  implementation: { title: 'Go to Implementation', label: 'implementation', find: findSavedJoxImplementations }
};

function savedPosition(text, offset) {
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return { line: lines.length - 1, character: lines.at(-1).length };
}

function registerNativeSourceLanguage(vscode, context, workspace) {
  const selector = { language: 'jade-nz', scheme: 'jade-source' };
  const savedSelector = { language: 'jade-jox', scheme: 'file' };
  const range = value => new vscode.Range(value.start.line, value.start.character, value.end.line, value.end.character);
  const binding = document => workspace.record(document.uri).document;
  const contains = (value, point) => value &&
    (point.line > value.start.line || point.line === value.start.line && point.character >= value.start.character) &&
    (point.line < value.end.line || point.line === value.end.line && point.character < value.end.character);
  const notice = message => vscode.window.setStatusBarMessage?.(message, 7000);
  const openedFile = uri => vscode.workspace?.textDocuments?.find(value => value.uri.scheme === 'file' &&
    path.relative(value.uri.fsPath, uri.fsPath) === '');

  async function savedDefinition(document, position, token, project, isCurrent) {
    const version = document.version;
    const current = () => !token?.isCancellationRequested && !document.isClosed && document.version === version && (!isCurrent || isCurrent());
    if (!current()) return;
    if (document.isDirty) {
      notice('Jade Definition uses saved JOX. Save your unsaved edits to resolve this location.');
      return;
    }
    try {
      const exact = await savedJoxMethodDefinition(project || workspace.projectForUri(document.uri), document, document.offsetAt(position), current);
      if (!current() || document.isDirty) return;
      if (exact) {
        const local = path.relative(document.uri.fsPath, exact.origin.file) === '';
        if (local) return { exact, location: new vscode.Location(document.uri,
          new vscode.Range(document.positionAt(exact.start), document.positionAt(exact.end))) };
        const uri = vscode.Uri.file(exact.origin.file);
        const opened = openedFile(uri);
        if (opened && (opened.isDirty || opened.getText() !== exact.origin.text)) {
          notice('The declaring JOX editor has unsaved or stale text. Its saved method position could not be confirmed.');
          return;
        }
        return { exact, location: new vscode.Location(uri, new vscode.Range(
          savedPosition(exact.origin.text, exact.start), savedPosition(exact.origin.text, exact.end))), targetText: exact.origin.text };
      }
      notice('Jade could not confirm a declaration here in the saved class or its saved ancestors.');
    } catch (error) {
      if (current()) notice('Jade could not confirm the saved JOX declaration. ' + error.message);
    }
  }

  function matchesSavedLocation(document, item, selection) {
    if (document.isDirty) return false;
    return item.sourceHash ? savedJoxSourceHash(document.getText()) === item.sourceHash : document.getText(selection) === item.method;
  }

  async function savedLocations(search, document, position, { token, project, isCurrent, includeDeclaration } = {}) {
    const version = document.version;
    const current = () => !token?.isCancellationRequested && !document.isClosed && !document.isDirty &&
      document.version === version && (!isCurrent || isCurrent());
    if (!current()) {
      if (document.isDirty && !token?.isCancellationRequested)
        notice('Jade ' + search.title + ' uses saved JOX. Save your unsaved edits to verify this location.');
      return [];
    }
    try {
      const owner = project || workspace.projectForUri(document.uri);
      const definition = await savedDefinition(document, position, token, owner, isCurrent);
      if (!definition || !current()) return [];
      const result = await search.find(owner, definition.exact, { token, isCurrent: current, includeDeclaration });
      if (result.cancelled || !current()) return [];
      const locations = [];
      for (const item of result.locations) {
        const uri = vscode.Uri.file(item.origin.file), selection = range(item.range);
        const opened = openedFile(uri);
        if (opened && !matchesSavedLocation(opened, item, selection)) continue;
        locations.push({ item, location: new vscode.Location(uri, selection) });
      }
      if (result.incomplete || locations.length !== result.locations.length) {
        const status = result.reason || 'Some saved locations could not be verified because an editor changed.';
        notice(locations.length ? status : 'No confirmed saved ' + search.label + 's found. ' + status);
      }
      return locations;
    } catch (error) {
      if (current()) notice('Jade could not verify saved ' + search.label + 's. ' + error.message);
      return [];
    }
  }

  async function navigateSavedMethod(action, { document, position, project, isCurrent }) {
    if (isCurrent && !isCurrent()) return;
    if (action === 'references' || action === 'implementation') {
      const search = searches[action];
      const version = document.version;
      const current = () => !document.isClosed && !document.isDirty && document.version === version && (!isCurrent || isCurrent());
      const results = await savedLocations(search, document, position, { project, isCurrent });
      if (!results.length || !current()) return;
      const choice = results.length === 1 ? results[0] : await vscode.window.showQuickPick(results.map(result => ({
        ...result, label: result.item.method,
        description: result.item.origin.schema + '::' + result.item.origin.name + ' · line ' + (result.item.range.start.line + 1)
      })), { placeHolder: 'Select a verified saved ' + search.label });
      if (!choice || !current()) return;
      const { uri, range: selection } = choice.location;
      const target = openedFile(uri) || await vscode.workspace.openTextDocument(uri);
      if (!current()) return;
      if (!matchesSavedLocation(target, choice.item, selection)) {
        notice('The editor changed before Jade could open its saved ' + search.label + '.');
        return;
      }
      const visible = vscode.window.visibleTextEditors?.find(editor => editor.document === target);
      await vscode.window.showTextDocument(target, {
        selection, viewColumn: visible?.viewColumn ?? vscode.ViewColumn.Beside
      });
      return;
    }
    if (action !== 'definition') return;
    const version = document.version;
    const current = () => !document.isClosed && !document.isDirty && document.version === version && (!isCurrent || isCurrent());
    const result = await savedDefinition(document, position, undefined, project, isCurrent);
    if (!result || !current()) return;
    const { location, targetText } = result;
    const target = targetText === undefined ? document : openedFile(location.uri) || await vscode.workspace.openTextDocument(location.uri);
    if (!current()) return;
    if (target.isDirty || targetText !== undefined && target.getText() !== targetText) {
      notice('The declaring JOX editor changed before Jade could open the declaration.');
      return;
    }
    const visible = vscode.window.visibleTextEditors?.find(editor => editor.document === target);
    await vscode.window.showTextDocument(target, {
      selection: location.range, viewColumn: visible?.viewColumn ?? vscode.ViewColumn.Beside
    });
  }

  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(savedSelector, {
      async provideDefinition(document, position, token) {
        return (await savedDefinition(document, position, token))?.location;
      }
    }),
    vscode.languages.registerCompletionItemProvider(selector, {
      provideCompletionItems(document) {
        const native = binding(document);
        // Native context belongs to the opened revision. Dirty edits do not
        // cause a speculative JS reparse or background revision replacement.
        return [...(native.context?.parameters || []), ...(native.context?.symbols || [])].map(symbol => ({
          label: symbol.name, detail: symbol.signature || symbol.kind, insertText: symbol.insertText || symbol.name,
          documentation: symbol.documentation
        }));
      }
    }, '.'),
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position) {
        if (document.isDirty) return;
        const native = binding(document);
        const symbol = [...(native.context?.symbols || []), ...(native.context?.parameters || [])]
          .find(value => contains(value.range || value.selectionRange, position));
        if (!symbol) return;
        const text = new vscode.MarkdownString(); text.isTrusted = false; text.supportHtml = false;
        text.appendCodeblock(symbol.signature || symbol.name, 'jade-nz');
        if (symbol.documentation) text.appendText('\n' + symbol.documentation);
        return new vscode.Hover(text, range(symbol.range || symbol.selectionRange));
      }
    }),
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(document, position, token) {
        const { project, document: native } = workspace.record(document.uri);
        const reference = native.context?.references?.find(value => contains(value.range, position));
        if (!reference?.entityId || document.isDirty) return;
        const uri = await project.files.open(reference.entityId, token);
        const target = project.files.binding(uri).projection.selectionRange;
        return target ? new vscode.Location(uri, range(target)) : undefined;
      }
    }),
    vscode.languages.registerDocumentSymbolProvider(selector, {
      provideDocumentSymbols(document) {
        if (document.isDirty) return;
        return (binding(document).members || []).filter(member => member.range && member.selectionRange).map(member =>
          new vscode.DocumentSymbol(member.name, member.signature || member.kind,
            vscode.SymbolKind[member.kind === 'method' ? 'Method' : member.kind === 'constant' ? 'Constant' : 'Property'],
            range(member.range), range(member.selectionRange)));
      }
    })
  );
  if (vscode.languages.registerImplementationProvider) {
    context.subscriptions.push(vscode.languages.registerImplementationProvider(savedSelector, {
      async provideImplementation(document, position, token) {
        return (await savedLocations(searches.implementation, document, position, { token })).map(result => result.location);
      }
    }));
  }
  if (vscode.languages.registerReferenceProvider) {
    context.subscriptions.push(vscode.languages.registerReferenceProvider(savedSelector, {
      async provideReferences(document, position, options, token) {
        const results = await savedLocations(searches.references, document, position, { token, includeDeclaration: options?.includeDeclaration });
        return results.length ? results.map(result => result.location) : undefined;
      }
    }));
  }
  return { binding, navigateSavedMethod };
}
module.exports = { registerNativeSourceLanguage };
