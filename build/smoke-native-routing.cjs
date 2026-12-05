const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = mkdtempSync(path.join(os.tmpdir(), 'cloudcode-routing-ui-'));
app.setPath('userData', path.join(root, 'profile'));
let config = { providerIds: ['mini'], expertProviderIds: ['expert'], localOnly: true, maxEscalationsPerTask: 1, confirmBeforeEscalation: true };
let saves = 0;
ipcMain.handle('rust-ui:command', (_event, command, args = {}) => {
  assert.equal(command, 'runtime_autoroute');
  if (args.config) { config = args.config; saves++; }
  return config;
});
const deadline = setTimeout(() => { console.error('Routing UI test timed out'); app.exit(1); }, 45000);
app.whenReady().then(async () => {
  let window;
  try {
    const { build } = await import('vite');
    await build({ configFile: false, esbuild: { jsx: 'automatic' }, define: { 'process.env.NODE_ENV': JSON.stringify('production') }, build: { outDir: root, emptyOutDir: false, lib: { entry: path.resolve(__dirname, 'native-routing-fixture.tsx'), formats: ['iife'], name: 'RoutingFixture', fileName: () => 'fixture.js' }, minify: false } });
    writeFileSync(path.join(root, 'index.html'), '<html><body><div id="root"></div><script src="fixture.js"></script></body></html>');
    window = new BrowserWindow({ show: false, width: 750, height: 800, webPreferences: { preload: path.join(__dirname, 'rust-ui-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    const verify = async enabled => window.webContents.executeJavaScript(`(async () => {
      const wait = async fn => { for (let i=0;i<150;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,20)); } throw Error('Routing settings did not load'); };
      await wait(()=>document.body.textContent.includes('First-responder agent'));
      const fieldset=document.querySelector('fieldset');
      const toggle=fieldset.querySelector('input[type=checkbox]');
      const select=fieldset.querySelector('select');
      if (${enabled} && !toggle.checked) throw Error('Enabled agent was not restored');
      if (select.options.length!==3 || [...select.options].some(o=>o.value==='expert')) throw Error('Cloud connection offered as first responder');
      if (select.value!=='fast') {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,'fast');
        select.dispatchEvent(new Event('change',{bubbles:true}));
        await wait(()=>select.value==='fast');
      }
      toggle.click();
      await wait(()=>toggle.checked===${!enabled});
      [...document.querySelectorAll('button')].find(b=>b.textContent==='Save routing settings').click();
      await wait(()=>document.body.textContent.includes('Connections saved.'));
    })()`);
    await window.loadFile(path.join(root, 'index.html'));
    await verify(false);
    assert.equal(config.firstResponderEnabled, true);
    assert.equal(config.firstResponderId, 'fast');
    await window.reload();
    await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    await verify(true);
    assert.equal(config.firstResponderEnabled, false);
    assert.deepEqual(config.providerIds, ['mini']);
    assert.deepEqual(config.expertProviderIds, ['expert']);
    assert.equal(config.localOnly, true);
    assert.equal(config.confirmBeforeEscalation, true);
    assert.equal(saves, 2);
    console.log(JSON.stringify({ status: 'passed', togglePersists: true, localCandidatesOnly: true, existingRoutingAndPrivacyPreserved: true }));
    clearTimeout(deadline); window.close();
  } catch (error) { console.error(error.stack || error); clearTimeout(deadline); app.exit(1); }
});
