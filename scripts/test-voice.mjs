import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { writeFile, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const output = '.arena-voice-test.mjs';
const bundled = await build({ entryPoints: ['lib/gemini.ts'], bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false });
await writeFile(output, bundled.outputFiles[0].text);
try {
  const { transcribeAudio, TRANSCRIBE_MODEL } = await import(pathToFileURL(`${process.cwd()}/${output}`));
  const metric = () => ({ gemini_model: TRANSCRIBE_MODEL, gemini_attempt_count: 0, gemini_response_ms: 0, gemini_fallback_used: false });
  const response = (text) => new Response(JSON.stringify({candidates:[{content:{parts:[{audioTranscription:{text}}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:12}}), {status:200});
  process.env.GEMINI_API_KEYS = 'test-key-one,test-key-two,test-key-three';
  delete process.env.GEMINI_API_KEY;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  let calls = [];
  for (const text of ['سلام دنیا', 'This is English.', 'سلام hello', '']) {
    calls = [];
    globalThis.fetch = async (url, opts) => { calls.push({url, opts}); return response(text); };
    const m = metric(); const result = await transcribeAudio(Buffer.from('audio'), 'audio/ogg', 1000, m);
    assert.equal(result.text, text); assert.equal(calls.length, 1); assert.equal(m.gemini_attempt_count, 1);
    const payload = JSON.parse(calls[0].opts.body);
    assert.match(calls[0].url, /gemini-3\.5-transcribe:generateContent$/);
    assert.deepEqual(payload.generationConfig.audioTranscriptionConfig, {mode:'SMART',languageCodes:[]});
    assert.equal(payload.contents[0].parts[1].inlineData.data, Buffer.from('audio').toString('base64'));
    console.log(`mock transcript length=${text.length} gemini_response_ms=${m.gemini_response_ms}`);
  }
  calls = []; globalThis.fetch = async (...args) => {calls.push(args); return calls.length === 1 ? new Response(null,{status:503}) : response('ok');};
  let m = metric(); assert.equal((await transcribeAudio(Buffer.alloc(1),'audio/ogg',100,m)).text, 'ok'); assert.equal(calls.length, 2); console.log(`503: ${calls.length} attempts, ${m.gemini_response_ms}ms`);
  calls = []; globalThis.fetch = async (...args) => {calls.push(args); return calls.length === 1 ? new Response(null,{status:429}) : response('ok');};
  m = metric(); assert.equal((await transcribeAudio(Buffer.alloc(1),'audio/ogg',100,m)).text, 'ok'); assert.equal(calls.length, 2); assert.notEqual(calls[0][1].headers['x-goog-api-key'], calls[1][1].headers['x-goog-api-key']); console.log(`429: ${calls.length} attempts, ${m.gemini_response_ms}ms`);
  calls = []; globalThis.fetch = async (...args) => {calls.push(args); throw new DOMException('timeout','TimeoutError');};
  m = metric(); await assert.rejects(transcribeAudio(Buffer.alloc(1),'audio/ogg',100,m), {name:'TimeoutError'}); assert.equal(calls.length,1); console.log(`timeout: ${calls.length} attempt, ${m.gemini_response_ms}ms`);
  calls = []; globalThis.fetch = async (...args) => {calls.push(args); return new Response(null,{status:400});};
  await assert.rejects(transcribeAudio(Buffer.alloc(1),'audio/ogg',100,metric()), /gemini http 400/); assert.equal(calls.length,1);
  console.log('Voice Gemini mock tests passed');
} finally { await unlink(output).catch(() => {}); }
