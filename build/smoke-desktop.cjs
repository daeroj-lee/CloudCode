const { app, BrowserWindow, nativeImage } = require('electron');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const http = require('node:http');

const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-smoke-'));
app.setName('CloudCode QA Smoke');
app.setPath('userData', root);
writeFileSync(path.join(root, 'workspace-storage.json'), JSON.stringify({
  'cloudcode-workspace-view': 'code',
  'cloudcode-provider': 'freeapi', 'cloudcode-selected-agent-v1': 'agency-code-reviewer',
  'cloudcode-freeapi-service': 'custom:12345678-aaaa',
  'cloudcode-workspaces-v1': JSON.stringify([{ id: '12345678-abcd', name: 'QA Workspace', kind: 'local', host: '', path: root }])
}));
const errors = [];
let checked = false;
let finished = false;
let fixtureServer;
const providerRequests = [];
const deadline = setTimeout(() => fail(new Error('Desktop verification exceeded 60 seconds.')), 60000);

function fail(error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  fixtureServer?.close();
  console.error(error.stack || error);
  app.exit(1);
}

process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);
app.on('browser-window-created', (_event, window) => {
  if (window.getBounds().width < 400) {
    window.webContents.setBackgroundThrottling(false); window.setOpacity(0);
    window.webContents.on('console-message', event => { if (event.level === 'error' || event.level >= 3) errors.push(event.message); });
    return;
  }
  let launchUrl = '';
  window.webContents.on('did-start-navigation', (_navigation, url, _inPlace, mainFrame) => {
    if (mainFrame && new URL(url).hash.includes('token=')) launchUrl = url;
  });
  window.webContents.setBackgroundThrottling(false);
  window.hide();
  window.webContents.on('render-process-gone', (_event, detail) => fail(new Error(`Renderer exited: ${detail.reason}`)));
  window.webContents.on('console-message', event => { if (event.level === 'error' || event.level >= 3) errors.push(event.message); });
  window.webContents.on('did-finish-load', async () => {
    if (checked) return;
    checked = true;
    try {
      const png = nativeImage.createFromBitmap(randomBytes(256 * 256 * 4), { width: 256, height: 256 }).toPNG().toString('base64');
      const result = await window.webContents.executeJavaScript(`(async () => {
        const waitFor = async (test, label = 'UI control') => { for (let i = 0; i < 100; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error(\`\${label} did not become available.\`); };
        const models = await waitFor(() => document.querySelector('[aria-label="Open model panel"]'), 'Model panel button');
        models.click();
        const webToolsStatus = await waitFor(() => {
          const value = document.querySelector('.web-tools-settings');
          return value?.textContent.includes('Native reader') && value.textContent.includes('Obscura rendering') && value.textContent.includes('Ready');
        }, 'Web Tools status');
        const profiles = await waitFor(() => { const value = document.querySelector('[aria-label="Agent profile"]'); return value?.options.length === 8 ? value : null; }, 'Eight agent profiles');
        const profileCount = profiles.options.length;
        const selectedAgent = profiles.value;
        const provider = document.querySelector('[aria-label="LLM provider"]');
        const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        selectSetter.call(provider, 'ollama'); provider.dispatchEvent(new Event('change', { bubbles: true }));
        const contextWindow = await waitFor(() => document.querySelector('[aria-label="Ollama context window"]'));
        const gpuLayers = document.querySelector('[aria-label="Ollama GPU layers"]');
        const maxSteps = document.querySelector('[aria-label="Maximum Ollama agent steps"]');
        inputSetter.call(contextWindow, '16384'); contextWindow.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => document.querySelector('[aria-label="Ollama context window"]')?.value === '16384');
        inputSetter.call(gpuLayers, '999'); gpuLayers.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => document.querySelector('[aria-label="Ollama GPU layers"]')?.value === '999');
        inputSetter.call(maxSteps, '20'); maxSteps.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => document.querySelector('[aria-label="Maximum Ollama agent steps"]')?.value === '20');
        document.querySelector('[aria-label="Keep Ollama model loaded"]').click();
        await waitFor(() => !document.querySelector('[aria-label="Keep Ollama model loaded"]').checked);
        document.querySelector('[aria-label="Add another Ollama server"]').click();
        const serverNameField = '[aria-label="New Ollama server name"]';
        const serverUrlField = '[aria-label="Ollama server URL"]';
        await waitFor(() => document.querySelector(serverNameField), 'New Ollama server fields');
        const serverUrl = document.querySelector(serverUrlField);
        inputSetter.call(serverUrl, 'http://127.0.0.1:11435'); serverUrl.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => document.querySelector(serverUrlField).value === 'http://127.0.0.1:11435');
        const serverName = document.querySelector(serverNameField);
        inputSetter.call(serverName, 'Test server'); serverName.dispatchEvent(new Event('input', { bubbles: true }));
        const saveServer = await waitFor(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Save server' && !button.disabled), 'Enabled Save server button');
        saveServer.click();
        await waitFor(() => document.querySelector('[aria-label="Saved Ollama server"]').value === 'http://127.0.0.1:11435', 'Saved fixture server');
        const savedServers = document.querySelector('[aria-label="Saved Ollama server"]');
        await waitFor(() => document.querySelector('[aria-label="Ollama context window"]')?.value === '8192');
        selectSetter.call(savedServers, 'http://127.0.0.1:11434'); savedServers.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => document.querySelector('[aria-label="Ollama context window"]')?.value === '16384');
        const runtimeSettings = {
          keepAlive: document.querySelector('[aria-label="Keep Ollama model loaded"]').checked,
          contextWindow: document.querySelector('[aria-label="Ollama context window"]').value,
          gpuLayers: document.querySelector('[aria-label="Ollama GPU layers"]').value,
          maxSteps: document.querySelector('[aria-label="Maximum Ollama agent steps"]').value
        };
        selectSetter.call(provider, 'freeapi'); provider.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => document.querySelector('[aria-label="Saved API provider"]'));
        [...document.querySelectorAll('button')].find(button => button.textContent === 'Fetch Models').click();
        const picker = await waitFor(() => document.querySelector('[role="combobox"]'));
        await waitFor(() => picker.textContent.includes('fixture-image'));
        await waitFor(() => !picker.disabled);
        picker.click();
        let modelMenu = await waitFor(() => document.querySelector('.model-picker-menu'));
        if (modelMenu.textContent.includes('fixture-missing')) throw new Error('Confirmed unavailable model was not hidden.');
        picker.click();
        const unavailableToggle = [...document.querySelectorAll('label')].find(label => label.textContent.startsWith('Show unavailable models')).querySelector('input');
        unavailableToggle.click();
        await waitFor(() => unavailableToggle.checked);
        picker.click();
        modelMenu = await waitFor(() => document.querySelector('.model-picker-menu'));
        if (!modelMenu.textContent.includes('fixture-missing (Unavailable)')) throw new Error('Unavailable-model inspection toggle did not restore the failed model.');
        picker.click(); unavailableToggle.click();
        await waitFor(() => !unavailableToggle.checked);
        picker.click(); modelMenu = await waitFor(() => document.querySelector('.model-picker-menu'));
        const imageBadgeCount = modelMenu.querySelectorAll('.model-image-icon').length;
        const eyeBadgeCount = modelMenu.querySelectorAll('.model-vision-icon').length;
        const imageOnlyNotice = document.body.textContent.includes('requires a provider image endpoint');
        const visionRow = [...modelMenu.querySelectorAll('[role="option"]')].find(row => row.textContent === 'fixture-vision');
        const visionHasGenerationIcon = !!visionRow.querySelector('.model-image-icon');
        [...modelMenu.querySelectorAll('[role="option"]')].find(row => row.textContent === 'fixture-text').click();
        await waitFor(() => document.querySelector('.model-validation.ready'));
        document.querySelector('[aria-label="Return to AI chat"]').click();
        const auto = await waitFor(() => document.querySelector('.ai-auto-approve-summary'));
        auto.click();
        await waitFor(() => document.querySelector('.ai-auto-approve-options'));
        const optionCount = document.querySelectorAll('.ai-auto-approve-options input').length;
        const textarea = document.querySelector('.ai-composer-input');
        const composerSpelling = textarea.spellcheck && textarea.getAttribute('autocorrect') === 'on' && textarea.getAttribute('autocapitalize') === 'sentences';
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(textarea, '@agent');
        textarea.focus(); textarea.setSelectionRange(6, 6);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        const menu = await waitFor(() => document.querySelector('[role="listbox"]'));
        const agentMentionCount = menu.querySelectorAll('[role="option"]').length;
        setter.call(textarea, 'Describe the screenshot.');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const imageBytes = Uint8Array.from(atob('${png}'), character => character.charCodeAt(0));
        const paste = new DataTransfer();
        paste.items.add(new File([imageBytes], 'QA screenshot.png', { type: 'image/png' }));
        textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: paste, bubbles: true, cancelable: true }));
        await waitFor(() => document.querySelector('[aria-label="Attached images"] img'));
        const drop = new DataTransfer();
        drop.items.add(new File([imageBytes], 'Dropped.png', { type: 'image/png' }));
        document.querySelector('.workspace-grid').dispatchEvent(new DragEvent('dragenter', { dataTransfer: drop, bubbles: true, cancelable: true }));
        textarea.dispatchEvent(new DragEvent('dragenter', { dataTransfer: drop, bubbles: true, cancelable: true }));
        textarea.dispatchEvent(new DragEvent('drop', { dataTransfer: drop, bubbles: true, cancelable: true }));
        await waitFor(() => document.querySelectorAll('[aria-label="Attached images"] img').length === 2);
        await waitFor(() => !document.querySelector('.file-drop-overlay'));
        document.querySelector('[aria-label="Remove Dropped.png"]').click();
        await waitFor(() => document.querySelectorAll('[aria-label="Attached images"] img').length === 1);
        const canvas = document.createElement('canvas'); canvas.width = 8; canvas.height = 8;
        canvas.getContext('2d').fillRect(0, 0, 8, 8);
        for (const mime of ['image/jpeg', 'image/webp']) {
          const formatTransfer = new DataTransfer();
          const formatBytes = Uint8Array.from(atob(canvas.toDataURL(mime).split(',')[1]), character => character.charCodeAt(0));
          const name = mime === 'image/jpeg' ? 'Format.jpg' : 'Format.webp';
          formatTransfer.items.add(new File([formatBytes], name, { type: mime }));
          const pickerInput = document.querySelector('.ai-composer-input-wrap input[type="file"]');
          pickerInput.files = formatTransfer.files;
          pickerInput.dispatchEvent(new Event('change', { bubbles: true }));
          await waitFor(() => document.querySelectorAll('[aria-label="Attached images"] img').length === 2);
          document.querySelector('[aria-label="Remove ' + name + '"]').click();
          await waitFor(() => document.querySelectorAll('[aria-label="Attached images"] img').length === 1);
        }
        const textModelBlocked = document.querySelector('.ai-composer-send').disabled && document.body.textContent.includes('reports no image support');
        document.querySelector('[aria-label="Preview QA screenshot.png"]').click();
        await waitFor(() => document.querySelector('[aria-label="Close image preview"]'));
        document.querySelector('[aria-label="Close image preview"]').click();
        document.querySelector('[aria-label="Open model panel"]').click();
        (await waitFor(() => document.querySelector('[role="combobox"]'))).click();
        const visionMenu = await waitFor(() => document.querySelector('.model-picker-menu'));
        [...visionMenu.querySelectorAll('[role="option"]')].find(row => row.textContent === 'fixture-vision').click();
        await waitFor(() => document.querySelector('[role="combobox"]')?.textContent.includes('fixture-vision'));
        await waitFor(() => document.querySelector('.model-validation.ready'));
        const selectedEye = !!document.querySelector('[role="combobox"] .model-vision-icon');
        document.querySelector('[aria-label="Return to AI chat"]').click();
        await waitFor(() => document.querySelector('.ai-composer-send') && !document.querySelector('.ai-composer-send').disabled);
        document.querySelector('.ai-composer-send').click();
        await waitFor(() => window.cloudCodeDesktop.loadChatHistory('default', 'main')?.messages.length === 2, 'First main-chat exchange');
        await waitFor(() => document.querySelector('[aria-label="Message images"] img'));
        const savedImage = window.cloudCodeDesktop.loadChatHistory('default', 'main').messages[0].attachments[0];
        await waitFor(() => !document.querySelector('.ai-stop-button.ai-composer-submit'));
        setter.call(textarea, 'Read the same screenshot again.');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => !document.querySelector('.ai-composer-send').disabled);
        document.querySelector('.ai-composer-send').click();
        await waitFor(() => window.cloudCodeDesktop.loadChatHistory('default', 'main')?.messages.length === 4, 'Second main-chat exchange');
        await waitFor(() => !document.querySelector('.ai-stop-button.ai-composer-submit'));
        [...document.querySelectorAll('.ai-composer-toolbar button')].find(button => button.textContent === 'Plan Mode').click();
        const question = await waitFor(() => document.querySelector('[aria-label="Consultation question"]'));
        const consultationSpelling = question.spellcheck && question.getAttribute('autocorrect') === 'on' && question.getAttribute('autocapitalize') === 'sentences';
        setter.call(question, 'Give a second opinion about the screenshot.');
        question.dispatchEvent(new Event('input', { bubbles: true }));
        const ask = await waitFor(() => [...document.querySelectorAll('.consult-actions button')].find(button => button.textContent === 'Ask' && !button.disabled));
        ask.click();
        await waitFor(() => document.querySelector('.consult-history')?.textContent.includes('pong'));
        document.querySelector('[aria-label="Close side consultation"]').click();
        document.querySelector('.workspace-entry[title="QA Workspace"]').click();
        await waitFor(() => document.querySelector('.ai-summary-workspace')?.textContent === 'QA Workspace');
        await window.cloudCodeDesktop.writeWorkspaceFile('12345678-abcd', 'nested/from-chat.txt', 'created through workspace tools');
        const physicalListing = await window.cloudCodeDesktop.listWorkspaceFiles('12345678-abcd');
        const physicalRead = await window.cloudCodeDesktop.readWorkspaceFile('12345678-abcd', 'nested/from-chat.txt');
        if (!physicalListing.entries.some(entry => entry.path === 'nested/from-chat.txt') || physicalRead.content !== 'created through workspace tools') throw new Error('Folder-backed Explorer did not expose a created workspace file.');
        await window.cloudCodeDesktop.deleteWorkspacePath('12345678-abcd', 'nested/from-chat.txt');
        if (document.querySelector('[aria-label="Message images"]')) throw new Error('Images leaked into a different workspace.');
        document.querySelector('.workspace-entry[title="Default"]').click();
        await waitFor(() => document.querySelector('[aria-label="Message images"] img'));
        const terminal = window.cloudCodeDesktop.terminalNew();
        let output = '';
        const unsubscribe = window.cloudCodeDesktop.onTerminalData(event => { if (event.terminalId === terminal.terminalId) output += event.data; });
        window.cloudCodeDesktop.terminalWrite("Write-Output ('CLOUDCODE_'+'QA_OK')\\r", terminal.terminalId);
        await waitFor(() => output.includes('CLOUDCODE_QA_OK'));
        unsubscribe();
        window.cloudCodeDesktop.terminalWrite('\\u0003', terminal.terminalId);
        window.cloudCodeDesktop.terminalClose(terminal.terminalId);
        return { profileCount, selectedAgent, runtimeSettings, optionCount, agentMentionCount, imageBadgeCount, eyeBadgeCount, selectedEye, textModelBlocked, savedImage, imageOnlyNotice, visionHasGenerationIcon, composerSpelling, consultationSpelling, webToolsReady: Boolean(webToolsStatus), dropAndRemove: true, jpegAndWebp: true, workspaceSwitch: true, physicalExplorer: true, terminalCommand: true, desktopBridge: !!window.cloudCodeDesktop };
      })()`);
      assert.equal(result.profileCount, 8);
      assert.equal(result.selectedAgent, 'agency-code-reviewer');
      assert.deepEqual(result.runtimeSettings, { keepAlive: false, contextWindow: '16384', gpuLayers: '999', maxSteps: '20' });
      assert.equal(result.optionCount, 6);
      assert.equal(result.webToolsReady, true);
      assert.equal(result.agentMentionCount, 8);
      assert.equal(result.imageBadgeCount, 1);
      assert.equal(result.eyeBadgeCount, 1);
      assert.equal(result.selectedEye, true);
      assert.equal(result.composerSpelling, true);
      assert.equal(result.consultationSpelling, true);
      assert.equal(result.textModelBlocked, true);
      assert.equal(result.dropAndRemove, true);
      assert.equal(result.workspaceSwitch, true);
      assert.equal(result.jpegAndWebp, true);
      assert.equal(result.visionHasGenerationIcon, false);
      assert.equal(result.imageOnlyNotice, true);
      assert.ok(providerRequests.some(item => item.model === 'fixture-missing'));
      assert.ok(providerRequests.filter(item => item.model === 'fixture-text').length >= 2);
      assert.equal(providerRequests.some(item => item.model === 'fixture-image'), false);
      const imageRequests = providerRequests.filter(item => Array.isArray(item.messages?.[1]?.content));
      assert.equal(imageRequests.length, 3);
      const generations = providerRequests.filter(item => item.stream);
      assert.equal(generations.length, 2);
      for (const generation of generations) {
        assert.equal(generation.messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'), true);
        assert.ok(Buffer.byteLength(JSON.stringify(generation)) > 128 * 1024);
      }
      const reloaded = once(window.webContents, 'did-finish-load');
      assert.ok(launchUrl, 'The authenticated launch URL must be available for reopening.');
      const reopenUrl = new URL(launchUrl);
      reopenUrl.searchParams.set('qaReload', '1');
      window.loadURL(reopenUrl.toString()).catch(fail);
      await reloaded;
      const restored = await window.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          if (document.querySelector('[aria-label="Message images"] img')) {
            const session = window.cloudCodeDesktop.loadChatHistory('default', 'main');
            const image = await window.cloudCodeDesktop.readImageAttachment('default', session.messages[0].attachments[0].id, false);
            return { count: session.messages.length, id: image.id, width: image.width };
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Saved image thumbnail did not reload.');
      })()`);
      assert.deepEqual(restored, { count: 4, id: result.savedImage.id, width: 256 });
      assert.equal(result.terminalCommand, true);
      assert.equal(result.desktopBridge, true);
      assert.deepEqual(errors, []);
      const waitForDesktop = async test => { for (let i = 0; i < 100; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Companion desktop window did not become ready.'); };
      await window.webContents.executeJavaScript(`(async () => {
        const waitFor = async test => { for (let i = 0; i < 100; i++) { if (test()) return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Main chat model did not become ready.'); };
        document.querySelector('[aria-label="Open model panel"]').click();
        await waitFor(() => document.querySelector('[aria-label="Return to AI chat"]'));
        [...document.querySelectorAll('button')].find(button => button.textContent === 'Fetch Models').click();
        await waitFor(() => document.querySelector('.model-validation.ready'));
        document.querySelector('[aria-label="Return to AI chat"]').click();
        const input = document.querySelector('.ai-composer-input');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Keep my main draft'); input.dispatchEvent(new Event('input', { bubbles: true }));
        window.cloudCodeDesktop.saveDuckSettings({ ...window.cloudCodeDesktop.duckSettings(), enabled: true });
      })()`);
      const terminalId = await window.webContents.executeJavaScript("window.cloudCodeDesktop.terminalStatus().terminalId");
      window.webContents.send('cloudcode-terminal:state', { terminalId, backend: 'ssh', alias: 'qa-ssh', reason: 'smoke' });
      await window.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          if (document.querySelector('.workspace-mode')?.textContent.includes('SSH:')) {
            const input = document.querySelector('.ai-composer-input');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('The simulated SSH terminal state did not reach the chat UI.');
      })()`);
      for (const keyCode of ['S', 's', 'h']) {
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      }
      const sshPhysicalTyping = await window.webContents.executeJavaScript(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const input = document.querySelector('.ai-composer-input');
        const value = input.value;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Keep my main draft');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return { value, focused: document.activeElement === input };
      })()`);
      assert.deepEqual(sshPhysicalTyping, { value: 'ssh', focused: true });
      window.webContents.send('cloudcode-terminal:state', { terminalId, backend: 'local', alias: '', reason: 'smoke' });
      const duck = await waitForDesktop(() => BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes('companion=duck')));
      await window.webContents.executeJavaScript('document.querySelector(\'[aria-label="Hide AI Assistant"]\').click()');
      const duckResult = await duck.webContents.executeJavaScript(`(async () => {
        const waitFor = async test => { for (let i = 0; i < 100; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Companion UI did not become ready.'); };
        await waitFor(() => window.cloudCodePet?.state().context?.canSend);
        const restrictedBridge = !window.cloudCodeDesktop && !window.cloudCodeStorage;
        document.querySelector('.duck-status').click();
        const input = await waitFor(() => document.querySelector('[aria-label="Message from desktop companion"]'));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Hello from the desktop duck.'); input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => !document.querySelector('[aria-label="Send companion message"]').disabled);
        document.querySelector('[aria-label="Send companion message"]').click();
        await waitFor(() => window.cloudCodePet.state().context.messages.length === 6);
        await waitFor(() => input.value === '');
        window.cloudCodePet.move({ x: 100, y: 100 }); window.cloudCodePet.savePosition();
        return { restrictedBridge, sharedHistory: true, expanded: window.cloudCodePet.state().expanded, tokenAbsent: !location.hash.includes('token'), spelling: input.spellcheck && input.getAttribute('autocorrect') === 'on' && input.getAttribute('autocapitalize') === 'sentences' };
      })()`);
      assert.equal(duckResult.restrictedBridge, true); assert.equal(duckResult.sharedHistory, true); assert.equal(duckResult.expanded, true); assert.equal(duckResult.tokenAbsent, true); assert.equal(duckResult.spelling, true);
      assert.equal(await window.webContents.executeJavaScript('document.querySelector(".ai-composer-input").value'), 'Keep my main draft');
      await duck.webContents.executeJavaScript('window.cloudCodePet.openCloudCode(); true');
      await window.webContents.executeJavaScript(`(async () => { for (let i = 0; i < 100; i++) { if (document.querySelector('[data-panel="assistant"]').style.display !== 'none') return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Companion did not restore the AI panel.'); })()`);
      await window.webContents.executeJavaScript(`(async () => {
        const waitFor = async test => { for (let i = 0; i < 100; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('Companion character settings did not become ready.'); };
        [...document.querySelectorAll('.titlebar-menu-button')].find(button => button.textContent === 'File').click();
        (await waitFor(() => [...document.querySelectorAll('.titlebar-menu button')].find(button => button.textContent.startsWith('Settings')))).click();
        (await waitFor(() => [...document.querySelectorAll('[aria-label="Settings categories"] button')].find(button => button.textContent === 'Desktop Companion'))).click();
        const select = await waitFor(() => document.querySelector('[aria-label="Companion character"]'));
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'orange-cat'); select.dispatchEvent(new Event('change', { bubbles: true }));
        await waitFor(() => window.cloudCodeDesktop.duckSettings().character === 'orange-cat');
        document.querySelector('[aria-label="Close settings"]').click();
      })()`);
      await duck.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          if (document.querySelector('[aria-label="Animated Eleceed-inspired orange cat companion"]') && document.querySelector('.duck-chat strong')?.textContent === 'CloudCode Cat') return;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('The saved orange cat character did not render.');
      })()`);
      const duckImageDirectory = path.resolve(__dirname, '../.runtime'); mkdirSync(duckImageDirectory, { recursive: true });
      const busyCycleStarted = await duck.webContents.executeJavaScript(`(async () => {
        const waitFor = async test => { for (let i = 0; i < 160; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 40)); } throw new Error('Cat busy-action cycle did not start.'); };
        const input = document.querySelector('[aria-label="Message from desktop companion"]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Show the busy action rotation.'); input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => !document.querySelector('[aria-label="Send companion message"]').disabled);
        document.querySelector('[aria-label="Send companion message"]').click();
        const observed = new Set();
        await waitFor(() => {
          const stack = document.querySelector('.duck-character.working .cat-pose-stack');
          if (stack?.dataset.action) observed.add(stack.dataset.action);
          return observed.size >= 3;
        });
        await new Promise(resolve => setTimeout(resolve, 180));
        const active = [...document.querySelectorAll('.cat-sticker.active')];
        const body = document.querySelector('.duck-body').getBoundingClientRect();
        const status = document.querySelector('.duck-status').getBoundingClientRect();
        const character = document.querySelector('.duck-character').getBoundingClientRect();
        return { label: document.querySelector('.duck-status').textContent, observed: [...observed], oneActivePose: document.querySelectorAll('.cat-sticker').length === 1 && active.length === 1 && getComputedStyle(active[0]).opacity === '1', separated: body.bottom < status.top, lowerBand: character.bottom - body.bottom > 20 };
      })()`);
      assert.equal(busyCycleStarted.label, 'Busy…'); assert.deepEqual(busyCycleStarted.observed, ['eating', 'typing', 'reading']); assert.equal(busyCycleStarted.oneActivePose, true); assert.equal(busyCycleStarted.separated, true); assert.equal(busyCycleStarted.lowerBand, true);
      const busyChatInput = await window.webContents.executeJavaScript(`(async () => {
        const input = document.querySelector('.ai-composer-input');
        window.dispatchEvent(new Event('cloudcode-focus-chat'));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'SSH typing remains available');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(resolve));
        return { enabled: !input.disabled, focused: document.activeElement === input, value: input.value, busy: input.getAttribute('aria-busy') };
      })()`);
      assert.deepEqual(busyChatInput, { enabled: true, focused: true, value: 'SSH typing remains available', busy: 'true' });
      const steeringPopup = await window.webContents.executeJavaScript(`(async () => {
        document.querySelector('.ai-steering-status button').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const field = document.querySelector('#steer-direction');
        if (!field || document.activeElement !== field) throw new Error('Steering input did not open and focus');
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(resolve));
        return { closed: !document.querySelector('#steer-direction'), draft: document.querySelector('.ai-composer-input').value };
      })()`);
      assert.deepEqual(steeringPopup, { closed: true, draft: 'SSH typing remains available' });
      const busyRename = await window.webContents.executeJavaScript(`(async () => {
        const composer = document.querySelector('.ai-composer-input');
        document.querySelector('.ai-chat-titlebar .chat-title-pencil').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const field = document.querySelector('.ai-chat-titlebar input[aria-label="Chat name"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Working session');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(resolve));
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { sameComposer: composer === document.querySelector('.ai-composer-input'), draft: composer.value, title: document.querySelector('.ai-chat-titlebar .chat-title-button')?.textContent };
      })()`);
      assert.deepEqual(busyRename, { sameComposer: true, draft: 'SSH typing remains available', title: 'Working session' });
      writeFileSync(path.join(duckImageDirectory, 'orange-cat-working.png'), (await duck.webContents.capturePage()).toPNG());
      const busyCycleStopped = await duck.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 150; i++) {
          const stack = document.querySelector('.cat-pose-stack');
          const active = [...document.querySelectorAll('.cat-sticker.active')];
          if (!document.querySelector('.duck-character').classList.contains('working') && stack?.dataset.action === 'idle' && active.length === 1 && active[0].classList.contains('cat-idle-pose')) return { label: document.querySelector('.duck-status').textContent, idleOnly: true };
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        throw new Error('Cat busy-action cycle did not return to idle after the reply.');
      })()`);
      assert.deepEqual(busyCycleStopped, { label: 'Ready to chat', idleOnly: true });
      duck.webContents.setBackgroundThrottling(true); duck.hide();
      await new Promise(resolve => setTimeout(resolve, 500));
      const hiddenAnimationsPaused = await duck.webContents.executeJavaScript(`document.documentElement.dataset.windowHidden === 'true' && getComputedStyle(document.querySelector('.cat-sticker.active')).animationPlayState === 'paused'`);
      assert.equal(hiddenAnimationsPaused, true, 'Companion animations did not pause while hidden');
      duck.showInactive(); duck.webContents.setBackgroundThrottling(false);

      await duck.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 100))))');
      const catDimensions = await duck.webContents.executeJavaScript(`(async () => {
        const images = [...document.querySelectorAll('.cat-sticker')]; await Promise.all(images.map(img => img.decode()));
        const alphas = images.map(img => { const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight; const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0); return ctx.getImageData(0, 0, 1, 1).data[3]; });
        return { width: document.querySelector('.duck-character').getBoundingClientRect().width, imagesLoaded: images.length === 1 && images[0].naturalWidth > 0 && images[0].classList.contains('cat-idle-pose'), transparentCorners: alphas.every(alpha => alpha === 0) };
      })()`);
      assert.ok(Math.abs(catDimensions.width - 98) < 1, 'The cat should be 30% smaller at the default size.');
      assert.equal(catDimensions.imagesLoaded, true); assert.equal(catDimensions.transparentCorners, true);
      const companionArea = require('electron').screen.getDisplayMatching(duck.getBounds()).bounds;
      const edgeLayout = await duck.webContents.executeJavaScript(`(async () => {
        const area = ${JSON.stringify(companionArea)};
        const waitFor = async test => { for (let i = 0; i < 100; i++) { if (test()) return; await new Promise(resolve => setTimeout(resolve, 40)); } throw new Error('Pet edge placement did not update.'); };
        for (const [x, y, side] of [[area.x + 150, area.y + 140, 'below'], [area.x + area.width - 30, area.y + area.height - 25, 'above']]) {
          window.cloudCodePet.move({ x, y });
          await waitFor(() => window.cloudCodePet.state().layout.anchor.x === x && document.querySelector('.duck-chat')?.dataset.side === side);
          const anchor = window.cloudCodePet.state().layout.anchor;
          window.cloudCodePet.expand(false); window.cloudCodePet.expand(true);
          if (JSON.stringify(window.cloudCodePet.state().layout.anchor) !== JSON.stringify(anchor)) throw new Error('Opening chat moved the pet.');
          const bounds = window.cloudCodePet.state().layout.bounds;
          if (bounds.x < area.x || bounds.y < area.y || bounds.x + bounds.width > area.x + area.width || bounds.y + bounds.height > area.y + area.height) throw new Error('Pet panel escaped the monitor.');
        }
        const previousX = window.cloudCodePet.state().layout.anchor.x;
        document.querySelector('.duck-body').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        await waitFor(() => window.cloudCodePet.state().layout.anchor.x === previousX - 10 && document.querySelector('.duck-character').classList.contains('facing-left'));
        return { adaptiveSides: true, anchoredExpansion: true, keyboardDirection: true, transparentImage: true };
      })()`);
      await duck.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const duckCapture = await duck.webContents.capturePage();
      assert.ok(duckCapture.toBitmap()[3] <= 8, 'Companion corners must remain transparent apart from the soft shadow.');
      writeFileSync(path.join(duckImageDirectory, 'orange-cat-companion.png'), duckCapture.toPNG());
      await window.webContents.executeJavaScript("window.cloudCodeDesktop.saveDuckSettings({ ...window.cloudCodeDesktop.duckSettings(), character: 'duck' }); true");
      await duck.webContents.executeJavaScript(`(async () => { for (let i = 0; i < 100; i++) { if (document.querySelector('[aria-label="Animated duck companion"]')) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('Switching back to duck did not render.'); })()`);
      await window.webContents.executeJavaScript("window.cloudCodeDesktop.saveDuckSettings({ ...window.cloudCodeDesktop.duckSettings(), character: 'orange-cat' }); true");
      await window.webContents.executeJavaScript('document.querySelector(\'.workspace-entry[title="QA Workspace"]\').click()');
      await duck.webContents.executeJavaScript(`(async () => { for (let i = 0; i < 100; i++) { if (window.cloudCodePet.state().context?.workspaceId === '12345678-abcd') return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Companion did not follow workspace switch.'); })()`);
      await window.webContents.executeJavaScript('document.querySelector(\'.workspace-entry[title="Default"]\').click()');
      await duck.webContents.executeJavaScript(`(async () => { for (let i = 0; i < 100; i++) { if (window.cloudCodePet.state().context?.workspaceId === 'default') return; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('Companion did not return to Default.'); })()`);
      await duck.webContents.executeJavaScript('setTimeout(() => window.cloudCodePet.hide(), 30); true');
      await waitForDesktop(() => duck.isDestroyed());
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ status: 'passed', duckCompanion: duckResult, edgeLayout, busyCycleStarted, busyCycleStopped, hiddenAnimationsPaused, busyChatInput, sshPhysicalTyping, characterSettingsUi: true, catRendered: true, duckSwitchPreserved: true, mainDraftPreserved: true, hiddenPanelChat: true, companionWorkspaceSwitch: true, companionClosed: true }));
      if (process.env.CLOUDCODE_SMOKE_CODEX === '1') {
        const cliVision = await window.webContents.executeJavaScript(`(async () => {
          const waitFor = async test => { for (let i = 0; i < 200; i++) { const value = test(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); } throw new Error('CLI vision UI did not become ready.'); };
          document.querySelector('[aria-label="Open model panel"]').click();
          const provider = await waitFor(() => document.querySelector('[aria-label="LLM provider"]'));
          const changeProvider = value => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(provider, value); provider.dispatchEvent(new Event('change', { bubbles: true })); };
          changeProvider('codex');
          await waitFor(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'ChatGPT sign-in'));
          [...document.querySelectorAll('button')].find(button => button.textContent === 'Fetch Models').click();
          await waitFor(() => document.querySelector('[role="combobox"] .model-vision-icon'));
          document.querySelector('[role="combobox"]').click();
          const menu = await waitFor(() => document.querySelector('.model-picker-menu'));
          const eyes = menu.querySelectorAll('.model-vision-icon').length;
          document.querySelector('[role="combobox"]').click();
          document.querySelector('[aria-label="Return to AI chat"]').click();
          const input = await waitFor(() => document.querySelector('.ai-composer-input'));
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Describe the saved screenshot.');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await waitFor(() => document.querySelector('.ai-composer-send') && !document.querySelector('.ai-composer-send').disabled);
          document.querySelector('[aria-label="Open model panel"]').click();
          const antigravityProvider = await waitFor(() => document.querySelector('[aria-label="LLM provider"]'));
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(antigravityProvider, 'antigravity');
          antigravityProvider.dispatchEvent(new Event('change', { bubbles: true }));
          await waitFor(() => document.body.textContent.includes('Native headless mode: text only.'));
          document.querySelector('[aria-label="Return to AI chat"]').click();
          await waitFor(() => document.querySelector('.chat-image-status.blocked'));
          return { codexEyes: eyes, codexImageSendEnabled: true, antigravityImageSendBlocked: document.querySelector('.ai-composer-send').disabled };
        })()`);
        assert.ok(cliVision.codexEyes > 0);
        assert.equal(cliVision.codexImageSendEnabled, true);
        assert.equal(cliVision.antigravityImageSendBlocked, true);
        console.log(JSON.stringify({ status: 'passed', ...cliVision, realInferenceRequests: 0 }));
      }
      const screenshotDirectory = path.resolve(__dirname, '../.runtime');
      mkdirSync(screenshotDirectory, { recursive: true });
      const chatLayout = await window.webContents.executeJavaScript(`(async () => {
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const draft = document.querySelector('.ai-composer-input').value;
        const viewButtons = [...document.querySelectorAll('[aria-label="Workspace view"] button')];
        viewButtons.find(button => button.textContent === 'Chat').click();
        await settle();
        const assistant = document.querySelector('[data-panel="assistant"]');
        const explorer = document.querySelector('[data-panel="explorer"]');
        const editor = document.querySelector('[data-panel="editor"]');
        if (getComputedStyle(assistant).display === 'none' || getComputedStyle(explorer).display === 'none') throw new Error('Chat view must show the sidebar and assistant.');
        if (editor && getComputedStyle(editor).display !== 'none') throw new Error('Chat view must hide the editor.');
        if (!document.querySelector('[aria-label="Start a new chat"]')) throw new Error('New chat control is missing.');
        document.querySelector('[aria-label="Hide explorer"]').click();
        await settle();
        if (document.querySelector('[data-panel="explorer"]')) throw new Error('Explorer did not hide.');
        document.querySelector('[aria-label="Show explorer"]').click();
        await settle();
        if (!document.querySelector('[data-panel="explorer"]')) throw new Error('Explorer did not return.');
        const terminal = document.querySelector('[data-panel="terminal"]');
        const terminalTabs = terminal.querySelectorAll('[role="tab"]').length;
        document.querySelector('[aria-label="Toggle chat terminal"]').click();
        await settle();
        if (getComputedStyle(terminal).display === 'none') throw new Error('Chat terminal did not open.');
        document.querySelector('[aria-label="Toggle chat terminal"]').click();
        await settle();
        if (terminal.querySelectorAll('[role="tab"]').length !== terminalTabs) throw new Error('Hiding the terminal lost its sessions.');
        if (document.querySelector('.ai-composer-input').value !== draft) throw new Error('Switching layouts lost the draft.');
        document.querySelector('[aria-label="Open settings"]').click();
        await settle();
        [...document.querySelectorAll('[aria-label="Settings categories"] button')].find(button => button.textContent === 'AI Models').click();
        await settle();
        [...document.querySelectorAll('.cloudcode-settings button')].find(button => button.textContent === 'Open model settings').click();
        await settle();
        if (!document.querySelector('.model-settings-inline') || document.querySelector('.cloudcode-settings')) throw new Error('AI Models settings did not open the working controls.');
        document.querySelector('[aria-label="Return to AI chat"]').click();
        await settle();
        const composer = document.querySelector('.ai-composer').getBoundingClientRect();
        const panel = assistant.getBoundingClientRect();
        const roundingTolerance = 0.5;
        if (composer.left < panel.left - roundingTolerance || composer.right > panel.right + roundingTolerance || composer.bottom > Math.min(panel.bottom, innerHeight) + roundingTolerance) throw new Error('The chat composer overflows its panel: ' + JSON.stringify({ composer, panel, viewportHeight: innerHeight, viewportWidth: innerWidth }));
        viewButtons.find(button => button.textContent === 'Code').click();
        await settle();
        viewButtons.find(button => button.textContent === 'Chat').click();
        await settle();
        return { sidebar: true, explorerToggle: true, newChat: true, centeredChat: true, terminalSessionsPreserved: true, draftPreserved: true, settingsNavigation: true, noOverflow: true };
      })()`);
      writeFileSync(path.join(screenshotDirectory, 'openwebui-layout.png'), (await window.webContents.capturePage()).toPNG());
      console.log(JSON.stringify({ status: 'passed', chatLayout }));
      await window.webContents.executeJavaScript(`(async () => {
        document.querySelector('[aria-label="Open model panel"]').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const provider = document.querySelector('[aria-label="LLM provider"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(provider, 'autoroute');
        provider.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 100));
      })()`);
      window.webContents.send('cloudcode-autoroute:state', {
        state: 'error', installed: true, error: 'Runtime verification failed: unsupported Node version.',
        providers: [], providerCount: 0, activeProviderCount: 0,
        logs: [{ level: 'error', text: 'The child process reported an unsupported runtime.', at: Date.now() }]
      });
      const autorouteErrorVisible = await window.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          const card = document.querySelector('.autoroute-setup-card');
          if (card?.querySelector('[role="alert"]')?.textContent.includes('unsupported Node version')
            && card.textContent.includes('The child process reported an unsupported runtime.')) return true;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return false;
      })()`);
      assert.equal(autorouteErrorVisible, true);
      console.log(JSON.stringify({ status: 'passed', autorouteErrorVisible }));
      writeFileSync(path.join(screenshotDirectory, 'vision-chat.png'), (await window.webContents.capturePage()).toPNG());
      console.log(JSON.stringify({ status: 'passed', ...result, imagePayloads: 3, planModeImage: true, restoredAfterReload: true }));
      clearTimeout(deadline);
      finished = true;
      fixtureServer.close();
      for (const item of BrowserWindow.getAllWindows()) item.close();
    } catch (error) { if (errors.length) console.error(JSON.stringify({ rendererErrors: errors })); fail(error); }
  });
});

const mainFile = process.env.CLOUDCODE_SMOKE_MAIN || path.resolve(__dirname, '../desktop/main.mjs');
async function start() {
  fixtureServer = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = raw ? JSON.parse(raw) : {};
    providerRequests.push(request);
    if (request.model === 'fixture-missing') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Model fixture-missing not found' } })); return; }
    if (raw.includes('Show the busy action rotation.')) await new Promise(resolve => setTimeout(resolve, 5600));
    if (request.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Fixture screenshot received.' } }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    const capabilityProbe = request.tools?.some(tool => tool?.function?.name === 'capability_probe');
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [
      { id: 'fixture-image', output_modalities: ['image'] },
      { id: 'fixture-text', input_modalities: ['text'], output_modalities: ['text'] },
      { id: 'fixture-missing', input_modalities: ['text'], output_modalities: ['text'] },
      { id: 'fixture-vision', input_modalities: ['text', 'image'], output_modalities: ['text'] }
    ] } : capabilityProbe ? { choices: [{ message: { content: null, tool_calls: [
      { id: 'fixture-probe', type: 'function', function: { name: 'capability_probe', arguments: '{"ok":true}' } }
    ] } }] } : { choices: [{ message: { content: 'pong' } }] }));
  });
  await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  const { setCustomFreeApiProvider } = await import(pathToFileURL(path.resolve(path.dirname(mainFile), '../server/free-api.mjs')).href);
  setCustomFreeApiProvider('custom:12345678-aaaa', { name: 'QA Fixture', baseUrl: `http://127.0.0.1:${fixtureServer.address().port}/v1`, apiKey: '' });
  await import(pathToFileURL(mainFile).href);
}
start().catch(fail);
