'use strict';
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const browser = { window: {} };
vm.runInNewContext(readFileSync(path.join(__dirname, '../../extension/media/method-editor.js'), 'utf8'), browser);

function preview() {
  const ownerDocument = {
    createDocumentFragment: () => ({ children: [], append(node) { this.children.push(node); } }),
    createTextNode: textContent => ({ textContent }),
    createElement: tag => ({ tag })
  };
  return { ownerDocument, replaceChildren(fragment) { this.children = fragment.children; } };
}

test('read-only Jade previews reuse the bundled tokenizer and preserve literal source text', () => {
  const element = preview();
  const source = 'total() unitTest;\r\n/* begin\r\n   return */\r\nbegin\r\n  write "if ""else"" <script>", 42; // end\r\nend;';
  browser.window.jadeMethodEditor.highlightSource(element, source);
  assert.equal(element.children.map(node => node.textContent).join(''), source);
  const tokens = element.children.filter(node => node.tag).map(node => [node.tag, node.className, node.textContent]);
  assert.deepEqual(tokens, [
    ['span', 'jade-syntax-keyword', 'unitTest'],
    ['span', 'jade-syntax-comment', '/* begin\r'],
    ['span', 'jade-syntax-comment', '   return */'],
    ['span', 'jade-syntax-keyword', 'begin'],
    ['span', 'jade-syntax-string', '"if ""else"" <script>"'],
    ['span', 'jade-syntax-number', '42'],
    ['span', 'jade-syntax-comment', '// end\r'],
    ['span', 'jade-syntax-keyword', 'end']
  ]);
});

test('JADE documentation comments, declared types and control keywords use distinct token styles', () => {
  const element = preview();
  const source = 'n : Integer;\n`for example\n  var : String`\nfor n := 1 to 2 do\nendfor;';
  browser.window.jadeMethodEditor.highlightSource(element, source);
  assert.deepEqual(element.children.filter(node => node.tag).map(node => [node.className, node.textContent]), [
    ['jade-syntax-type', 'Integer'],
    ['jade-syntax-comment', '`for example'],
    ['jade-syntax-comment', '  var : String`'],
    ['jade-syntax-keyword', 'for'],
    ['jade-syntax-number', '1'],
    ['jade-syntax-keyword', 'to'],
    ['jade-syntax-number', '2'],
    ['jade-syntax-keyword', 'do'],
    ['jade-syntax-keyword', 'endfor']
  ]);
});

test('read-only Jade previews preserve huge methods as plain source', () => {
  const element = preview(), text = 'begin\n'.repeat(50000);
  browser.window.jadeMethodEditor.highlightSource(element, text);
  assert.equal(element.textContent, text);
  assert.equal(element.children, undefined);
});
