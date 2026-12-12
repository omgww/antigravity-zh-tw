const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  translateTimeUnits,
  DYNAMIC_RULES,
  isCoveredByDictOrDynamic,
  isTemplateCoveredByDynamic
} = require(path.join(ROOT, 'dom-translator.js'));
const {
  inspectDictionary,
  translateBatchViaGemini,
  translateMissingStrings,
  validateGeminiApiKey,
  resolveGeminiModels,
  parseGeminiTranslationResponse,
  extractApiErrorMessage
} = require(path.join(ROOT, 'scan-ui-strings.js'));
const {
  BOOTSTRAP_LINE,
  parseAsar,
  buildPatchedAsarBuffer,
  buildRestoredAsarBuffer,
  runPostUpdate
} = require(path.join(ROOT, 'patch-asar.js'));

function createFakeAsarBuffer(mainContent = 'console.log("ok");\n', version = '2.40.0') {
  const pkgBuf = Buffer.from(JSON.stringify({ name: 'antigravity', version, main: 'dist/main.js' }), 'utf8');
  const mainBuf = Buffer.from(mainContent, 'utf8');
  const headerObj = {
    files: {
      'package.json': { size: pkgBuf.length, offset: '0' },
      dist: {
        files: {
          'main.js': { size: mainBuf.length, offset: String(pkgBuf.length) }
        }
      }
    }
  };
  const headerJsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const paddedLen = (headerJsonBuf.length + 3) & ~3;
  const headerPadded = Buffer.alloc(paddedLen);
  headerJsonBuf.copy(headerPadded);
  const pickle = Buffer.alloc(16);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(8 + paddedLen, 4);
  pickle.writeUInt32LE(4 + paddedLen, 8);
  pickle.writeUInt32LE(headerJsonBuf.length, 12);
  return Buffer.concat([pickle, headerPadded, pkgBuf, mainBuf]);
}

test('translateTimeUnits 正確處理 < 1m 與單位邊界', () => {
  assert.equal(translateTimeUnits('< 1m'), '小於 1 分鐘');
  assert.equal(translateTimeUnits('<1m'), '小於 1 分鐘');
  assert.equal(translateTimeUnits('5m'), '5 分鐘');
  assert.equal(translateTimeUnits('2h 30m'), '2 小時 30 分鐘');
  assert.equal(translateTimeUnits('3 days'), '3 天');
  assert.equal(translateTimeUnits('< 1ms'), '< 1ms');
});

test('DYNAMIC_RULES 正向轉換與負向探針檢查', () => {
  const applyDynamic = (text) => {
    for (const rule of DYNAMIC_RULES) {
      const m = text.match(rule.regex);
      if (m) return rule.render(m);
    }
    return null;
  };

  assert.equal(applyDynamic('Resets in < 1m'), '小於 1 分鐘 後重設');
  assert.equal(applyDynamic('Updated 3m 20s ago'), '3 分鐘 20 秒 前更新');
  assert.equal(applyDynamic('Downloads, 45% complete'), '下載中，已完成 45%');
  assert.equal(applyDynamic('Rewind to before Fix login'), '回溯至「Fix login」之前');
  assert.equal(applyDynamic('Controls permissions for remote conversations.'), '控制 remote 對話的權限設定。');

  const negativeProbes = [
    'README.md',
    'src/index.ts',
    'C:\\Users\\demo\\project',
    'feature/login-fix',
    'https://example.com/docs',
    'v2.40.0',
    'main',
    'Gemini 2.5 Pro',
    'Error',
    'Plan'
  ];
  for (const probe of negativeProbes) {
    for (const rule of DYNAMIC_RULES) {
      assert.equal(rule.regex.test(probe), false, `規則 ${rule.regex} 不應誤匹配 "${probe}"`);
    }
  }
});

test('isCoveredByDictOrDynamic 與 isTemplateCoveredByDynamic 正常運作', () => {
  const keys = new Set(['Save', 'Search settings']);
  assert.equal(isCoveredByDictOrDynamic(keys, 'Save'), true);
  assert.equal(isCoveredByDictOrDynamic(keys, 'Save...'), true);
  assert.equal(isCoveredByDictOrDynamic(keys, 'Save (Ctrl+S)'), true);
  assert.equal(isCoveredByDictOrDynamic(keys, 'Go to slide 3'), true);
  assert.equal(isCoveredByDictOrDynamic(keys, 'Untranslated Phrase'), false);
  assert.equal(isTemplateCoveredByDynamic('Controls permissions for ${env} conversations.'), true);
});

test('zh-tw.json 字典結構與發布門檻完整性', () => {
  const info = inspectDictionary();
  const meta = info.raw._meta || {};
  assert.ok(typeof meta.version === 'string' && meta.version.length > 0, '缺少 _meta.version');
  assert.equal(meta.auto_translate, false, '發布版 _meta.auto_translate 必須為 false');
  assert.equal(meta.total_entries, info.existingKeys.size, '_meta.total_entries 與實際詞條數不符');
  assert.equal(info.emptyEntries.length, 0, '存在空白譯文');
  assert.equal(info.duplicateConflict.length, 0, '存在衝突重複詞條');
});

test('patch-asar 補丁注入與還原往返一致', () => {
  const origMain = '"use strict";\nconsole.log("hello");\n';
  const origBuf = createFakeAsarBuffer(origMain, '2.40.0');
  const parsedOrig = parseAsar(origBuf);
  assert.equal(parsedOrig.version, '2.40.0');
  assert.equal(parsedOrig.isPatched, false);

  const patched = buildPatchedAsarBuffer(origBuf);
  const parsedPatched = parseAsar(patched.buffer);
  assert.equal(parsedPatched.isPatched, true);
  assert.equal(parsedPatched.isCurrentPath, true);
  assert.ok(parsedPatched.mainContent.startsWith(BOOTSTRAP_LINE));

  const restored = buildRestoredAsarBuffer(patched.buffer);
  assert.equal(restored.changed, true);
  const parsedRestored = parseAsar(restored.buffer);
  assert.equal(parsedRestored.isPatched, false);
  assert.equal(parsedRestored.mainContent, origMain);
});

test('runPostUpdate 於找不到檔案或非 restart 執行中狀態正確略過', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-zhtw-test-'));
  const logs = [];
  const noopLog = (msg) => logs.push(msg);
  try {
    const missingOk = await runPostUpdate('silent', path.join(tmpDir, 'missing.asar'), { log: noopLog });
    assert.equal(missingOk, false);
    assert.ok(logs.some((l) => l.includes('找不到 app.asar')));

    const fakeAsarPath = path.join(tmpDir, 'app.asar');
    fs.writeFileSync(fakeAsarPath, createFakeAsarBuffer('console.log(1);\n', '2.40.0'));
    let launched = false;
    const skippedOk = await runPostUpdate('silent', fakeAsarPath, {
      isRunning: () => true,
      launchApp: () => {
        launched = true;
      },
      log: noopLog
    });
    assert.equal(skippedOk, false);
    assert.equal(launched, false);
    assert.ok(logs.some((l) => l.includes('略過背景自動套用')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hook-main.js 主視窗 Loopback 網址正規式正負向驗證', () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, 'hook-main.js'), 'utf8');
  const m = hookSrc.match(/return\s+(\/\^https\?[^;]+\/i)\.test\(url\);/);
  assert.ok(m, '無法於 hook-main.js 找到 isHubWebContents 網址正規式');
  const re = new RegExp(m[1].slice(1, m[1].lastIndexOf('/')), 'i');

  for (const okUrl of [
    'http://127.0.0.1:59719/',
    'https://127.0.0.1:59719',
    'http://localhost:8080/chat',
    'http://[::1]:59719/'
  ]) {
    assert.equal(re.test(okUrl), true, `應允許主視窗網址: ${okUrl}`);
  }
  for (const badUrl of [
    'data:text/html,hi',
    'about:blank',
    'https://127.0.0.1.evil.com:8080/',
    'https://example.com/',
    'http://127.0.0.1/',
    'file:///C:/test.html'
  ]) {
    assert.equal(re.test(badUrl), false, `不應匹配非主視窗網址: ${badUrl}`);
  }
});

test('Antigravity-zhTW.cmd 維持 CRLF 換行符並支援 AGY_PATH', () => {
  const cmd = fs.readFileSync(path.join(ROOT, 'Antigravity-zhTW.cmd'), 'utf8');
  assert.ok(cmd.includes('\r\n'), 'Antigravity-zhTW.cmd 缺少 CRLF');
  assert.equal(cmd.replace(/\r\n/g, '').includes('\n'), false, 'Antigravity-zhTW.cmd 混入單獨 LF');
  assert.match(cmd, /if defined AGY_PATH/i, '無 Node.js 模式應優先檢查 AGY_PATH');
});

test('resolveGeminiModels 預設使用現代模型並支援 GEMINI_MODEL 覆寫去重', () => {
  const defaults = resolveGeminiModels('');
  assert.deepEqual(defaults, [
    'gemini-flash-lite-latest',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest'
  ]);
  assert.equal(defaults.includes('gemini-2.5-flash'), false);

  const custom = resolveGeminiModels('models/gemini-3.8-flash');
  assert.equal(custom[0], 'gemini-3.8-flash');
  assert.equal(custom.length, 4);

  const deduped = resolveGeminiModels('gemini-flash-latest');
  assert.deepEqual(deduped, [
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-3.5-flash-lite'
  ]);
});

test('parseGeminiTranslationResponse 過濾思考段、剝除程式碼圍欄並驗證物件型別', () => {
  const withThoughtAndFence = {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: 'Let me think about the translation...' },
            { text: '```json\n{"Save": "儲存", "Cancel": "取消"}\n```' }
          ]
        }
      }
    ]
  };
  assert.deepEqual(parseGeminiTranslationResponse(withThoughtAndFence), {
    Save: '儲存',
    Cancel: '取消'
  });

  assert.throws(
    () => parseGeminiTranslationResponse({ candidates: [{ content: { parts: [{ text: '["Save"]' }] } }] }),
    /非預期 JSON 物件/
  );
  assert.throws(
    () => parseGeminiTranslationResponse({ candidates: [{ content: { parts: [{ thought: true, text: 'only thought' }] } }] }),
    /正文為空/
  );
});

test('extractApiErrorMessage 擷取 Google API 錯誤訊息並容錯非 JSON 回應', () => {
  const jsonBody = JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } });
  assert.equal(
    extractApiErrorMessage(400, jsonBody),
    'HTTP 400: API key not valid. Please pass a valid API key.'
  );
  assert.equal(extractApiErrorMessage(502, '<html>Bad Gateway</html>'), 'HTTP 502');
});

test('translateBatchViaGemini 與 validateGeminiApiKey 使用標頭傳遞金鑰並正確分流備援', async () => {
  const calls = [];
  const res = await translateBatchViaGemini(['Save'], 'demo-secret-key', {
    envModel: '',
    requestJson: async (url, options) => {
      calls.push({ url, headers: options.headers });
      if (calls.length === 1) {
        const err = new Error('HTTP 429: Quota exceeded');
        err.statusCode = 429;
        throw err;
      }
      return {
        candidates: [{ content: { parts: [{ text: '{"Save": "儲存"}' }] } }]
      };
    }
  });
  assert.deepEqual(res, { Save: '儲存' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.includes('key='), false);
  assert.equal(calls[0].headers['x-goog-api-key'], 'demo-secret-key');
  assert.ok(calls[0].url.includes('gemini-flash-lite-latest'));
  assert.ok(calls[1].url.includes('gemini-3.5-flash-lite'));

  let authAttempts = 0;
  await assert.rejects(
    () =>
      translateBatchViaGemini(['Save'], 'bad-key', {
        envModel: '',
        requestJson: async () => {
          authAttempts++;
          const err = new Error('HTTP 403: Forbidden');
          err.statusCode = 403;
          throw err;
        }
      }),
    /HTTP 403/
  );
  assert.equal(authAttempts, 1, '收到 403 權限錯誤應立即中止，不應浪費嘗試備援模型');

  let validateReq = null;
  const check = await validateGeminiApiKey('demo-secret-key', {
    requestJson: async (url, options) => {
      validateReq = { url, headers: options.headers };
      return { models: [] };
    }
  });
  assert.equal(check.ok, true);
  assert.equal(validateReq.url.includes('key='), false);
  assert.equal(validateReq.headers['x-goog-api-key'], 'demo-secret-key');
});

test('translateMissingStrings 過濾原樣回傳並在 403 時停止後續批次', async () => {
  const { results, hadError } = await translateMissingStrings(['Save File', 'No Change'], 'gemini', {
    provider: { type: 'gemini', key: 'demo-key' },
    envModel: '',
    requestJson: async () => ({
      candidates: [
        { content: { parts: [{ text: '{"Save File": "儲存檔案", "No Change": "No Change"}' }] } }
      ]
    })
  });
  assert.equal(hadError, false);
  assert.deepEqual({ ...results }, { 'Save File': '儲存檔案' });

  let batchCalls = 0;
  const authRes = await translateMissingStrings(['Item A', 'Item B', 'Item C'], 'gemini', {
    provider: { type: 'gemini', key: 'bad-key' },
    batchSize: 1,
    envModel: '',
    requestJson: async () => {
      batchCalls++;
      const err = new Error('HTTP 403: Forbidden');
      err.statusCode = 403;
      throw err;
    }
  });
  assert.equal(authRes.hadError, true);
  assert.equal(batchCalls, 1, '第 1 批遇到 403 後不應繼續發送後續批次');
});
