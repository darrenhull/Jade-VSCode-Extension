'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { ClassWorkspaceCopilot } = require('../src/ClassWorkspaceCopilot');
const { withClassWorkspace } = require('./class-workspace-ui-capture.cjs');

exports.run = async (_context, api) => {
  const folder = vscode.workspace.workspaceFolders[0];
  const file = path.join(folder.uri.fsPath, 'schemas', 'Ledger', 'types', 'Widget.jox');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '<Class name="Widget"><JadeMethod name="getValue"><source>getValue() : Integer;\nbegin\n  return 1;\nend;</source></JadeMethod></Class>');
  fs.writeFileSync(path.join(folder.uri.fsPath, 'schemas', 'Ledger.jox'), '<Schema name="Ledger"/>');
  const project = api.workspace.project(folder);
  await api.classView.workspaces.openWorkingClass(project, { schema: 'Ledger', name: 'Widget' });
  const originalSuggest = ClassWorkspaceCopilot.prototype.suggest;
  const captures = process.env.JADE_CLASS_WORKSPACE_SCREENSHOTS;
  const screenshots = [];
  try {
    ClassWorkspaceCopilot.prototype.suggest = async ({ text, prompt }) => {
      assert.match(text, /return 2/);
      assert.equal(prompt, 'Return three');
      return text.replace('return 2', 'return 3');
    };
    await vscode.commands.executeCommand('jadeNative.tools.focus');
    await withClassWorkspace(Number(process.env.JADE_CLASS_WORKSPACE_DEBUG_PORT), async browser => {
      await browser.wait('document.querySelectorAll("[role=treeitem]").length === 1', 'saved class method');
      await browser.evaluate('document.querySelector("[role=treeitem]").click()');
      await browser.wait('document.querySelector(".cm-content")?.isContentEditable', 'inline editable member');
      await browser.evaluate('document.querySelector(".cm-content").focus()');
      await browser.key('a', 65, 2);
      await browser.type('getValue() : Integer;\nbegin\n  return 2;\nend;');
      await browser.wait('document.getElementById("source-status").textContent.includes("Unsaved")', 'buffer edit');
      screenshots.push(await browser.screenshot(path.join(captures, 'inline-member-and-tools.png')));
      await browser.evaluate('document.getElementById("copilot-edit").click()');
      await browser.evaluate('document.getElementById("copilot-prompt").value = "Return three"; [...document.querySelectorAll("button")].find(b=>b.textContent==="Send to Copilot").click()');
      await browser.wait('document.querySelector("pre[aria-label=\\"Proposed member source\\"]")?.textContent.includes("return 3")', 'Copilot review');
      screenshots.push(await browser.screenshot(path.join(captures, 'inline-copilot-review.png')));
      await browser.evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent==="Apply suggestion").click()');
      await browser.wait('document.querySelector(".cm-content").textContent.includes("return 3")', 'applied Copilot source');
      await browser.evaluate('document.getElementById("save-document").click()');
      await browser.wait('document.getElementById("save-feedback").textContent.endsWith("Saved")', 'backing JOX saved');
      assert.match(fs.readFileSync(file, 'utf8'), /return 3/);
      assert.equal(await browser.windowEvaluate('Array.from(document.querySelectorAll(".monaco-list-row")).some(row => row.textContent.trim() === "Scratch Pad")'), true);
      const notebook = await vscode.commands.executeCommand('jadeNative.newWorkspace');
      assert.equal(notebook?.notebookType, 'jade-workspace');
      const until = async (probe, description) => {
        for (let i = 0; i < 100; i++) {
          if (await probe()) return;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail('Timed out waiting for ' + description);
      };
      await until(() => browser.windowEvaluate(`
        [...document.querySelectorAll('.cell-status-item')].some(item => {
          if (!item.textContent.includes('Choose schema')) return false;
          item.click();
          return true;
        })`), 'Scratch Pad cell schema action');
      await until(() => browser.windowEvaluate(`
        [...document.querySelectorAll('.quick-input-widget .monaco-list-row')].some(item => item.textContent.trim() === 'Ledger')
      `), 'saved schema in picker');
      screenshots.push(await browser.screenshot(path.join(captures, 'scratch-pad-schema.png')));
      await browser.keyInWindow('Enter', 13);
      await until(() => notebook.metadata.schema === 'Ledger', 'selected schema persisted on the Scratch Pad');
      const testing = path.join(folder.uri.fsPath, 'schemas', 'LedgerTestSchema');
      fs.mkdirSync(path.join(testing, 'types'), { recursive: true });
      fs.writeFileSync(testing + '.jox', '<Schema name="LedgerTestSchema"/>');
      fs.writeFileSync(path.join(testing, 'types', 'BalanceCases.jox'),
        '<Class name="BalanceCases"><superclass name="SharedLedgerTest"/><JadeMethod name="testOverdraw"><unitTestFlags>Test</unitTestFlags></JadeMethod></Class>');
      await vscode.commands.executeCommand('workbench.view.testing.focus');
      await vscode.commands.executeCommand('jadeNative.refreshTests');
      await until(() => browser.windowEvaluate(`
        [...document.querySelectorAll('.pane-header')].some(item => /Testing|Test Explorer/.test(item.textContent))
      `), 'Testing view');
      const discovered = api.testing.controller.items.get(folder.uri.toString());
      assert.equal(discovered?.children.size, 1);
      await until(() => browser.windowEvaluate(`
        [...document.querySelectorAll('.monaco-list-row')].some(item => item.textContent.includes('BalanceCases')) ||
        (document.querySelector('.sidebar .monaco-tl-twistie.collapsed')?.click(), false)
      `), 'saved test listed without preparing a semantic source snapshot');
      assert.equal(project.provider.snapshot, undefined);
      screenshots.push(await browser.screenshot(path.join(captures, 'saved-test-discovery.png')));
    });
    fs.writeFileSync(process.env.JADE_HEADLESS_HOST_REPORT, JSON.stringify({ passed: true, screenshots, copilot: 'fixture model' }));
  } finally { ClassWorkspaceCopilot.prototype.suggest = originalSuggest; }
};
