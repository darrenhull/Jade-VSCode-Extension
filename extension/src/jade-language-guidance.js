'use strict';

const JADE_LANGUAGE_FILES = [
  'SKILL.md',
  'references/language-reference.md',
  'references/syntax-reference.md',
  'references/primitive-types.md',
  'references/language-syntax.md'
];

function jadeLanguageGuidance(vscode, extensionUri) {
  if (!extensionUri || !vscode.Uri?.joinPath) return [];
  return JADE_LANGUAGE_FILES.map(relative =>
    vscode.Uri.joinPath(extensionUri, 'skills', 'jade-language', ...relative.split('/')));
}

module.exports = { jadeLanguageGuidance };
