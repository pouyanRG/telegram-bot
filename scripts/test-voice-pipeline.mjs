import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {writeFile, unlink} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// Exercise the real handler with controlled dependencies; no network or database.
const mocks = {
 './config': `export const VOICE={maxSeconds:600,maxBytes:6000000}; export const pickVoiceTier=()=>({cost:2,pro:false}); export const formatResetIn=()=>'';`,
 './ctxCache': `export const getCtxUserState=()=>({loaded:false});`,
 './menu': `export const cancelMenu=()=>({});`,
 './db': `export const getDb=()=>({select:()=>({from:()=>({where:async()=>[]})}),insert:()=>({values:()=>({onConflictDoUpdate:async()=>{}})})});`,
 './tokens': `export const dailyLimit=()=>100; export const getUsedToday=async()=>0; export const getUserState=async()=>({isPro:false}); export const chargeJob=async()=>{globalThis.state.charged++;return {used:2}};`,
 './jobs': `export const reapStaleJobs=async()=>{}; export const startJob=async()=>({status:'ok',id:1}); export const isJobProcessing=async()=>true; export const finishJob=async()=>{globalThis.state.finished++;return !globalThis.state.finishFailure}; export const failJob=async()=>{globalThis.state.refunded++;if(globalThis.state.refundFailure) throw Error('db failure')};`,
 './telegramFile': `export const downloadTelegramFile=async()=>Buffer.from('mock audio');`,
 './ogg': `export const oggOpusDurationSec=()=>10;`,
 './admins': `export const withThinking=async(ctx,fn)=>fn();`,
 './gemini': `export const TRANSCRIBE_MODEL='gemini-3.5-transcribe'; export const transcribeAudio=async()=>{globalThis.state.calls++;if(globalThis.state.timeout) throw new DOMException('timeout','TimeoutError');return {text:'سلام',promptTokens:12,truncated:false}};`,
 './mode': `export const isVoiceMode=async()=>true;`,
 './operationalErrors': `export const logOperationalError=async()=>{};`,
 './rateLimit': `export const getRedis=()=>({get:async()=>globalThis.state.cached, set:async(key,value)=>{globalThis.state.cached=value}});`,
 './schema': `export const cache={data:1,updatedAt:2,key:3};`,
};
const file='.arena-voice-pipeline-test.mjs';
const result=await build({entryPoints:['lib/voice.ts'],bundle:true,platform:'node',format:'esm',packages:'external',write:false,plugins:[{name:'voice-mocks',setup(b){b.onResolve({filter:/.*/},args=>mocks[args.path]?{path:args.path,namespace:'mock'}:undefined);b.onLoad({filter:/.*/,namespace:'mock'},args=>({contents:mocks[args.path],loader:'js'}));}}]});
await writeFile(file,result.outputFiles[0].text);
try {
 const {handleVoice}=await import(pathToFileURL(`${process.cwd()}/${file}`));
 const context=()=>({update:{update_id:1},message:{message_id:1,voice:{file_id:'x',file_unique_id:'u',duration:10,file_size:100,mime_type:'audio/ogg'}},from:{id:1},chat:{id:1},reply:async()=>({message_id:1}),replyWithChatAction:async()=>{},api:{}});
 globalThis.state={charged:0,refunded:0,finished:0,calls:0,timeout:true};
 await handleVoice(context()); assert.equal(state.charged,1); assert.equal(state.refunded,1); assert.equal(state.finished,0); assert.equal(state.calls,1);
 console.log('Timeout: handler called failJob after charge (mock; atomic DB refund not exercised)');
 globalThis.state={charged:0,refunded:0,finished:0,calls:0,timeout:true,refundFailure:true};
 const failedCtx=context(); const replies=[]; failedCtx.reply=async(text)=>{replies.push(text);return {message_id:1}};
 await handleVoice(failedCtx); assert.match(replies.at(-1), /تأیید نشد/);
 console.log('Refund DB failure: user is not told refund succeeded');
 globalThis.state={charged:0,refunded:0,finished:0,calls:0,timeout:false,finishFailure:true};
 const finishCtx=context(); const finishReplies=[]; finishCtx.reply=async(text)=>{finishReplies.push(text);return {message_id:1}};
 await handleVoice(finishCtx); assert.equal(state.refunded,1); assert.equal(state.cached,undefined);
 assert.match(finishReplies.at(-1), /وضعیت توکن/);
 console.log('Job finalization failure: no cache and no false success');
 globalThis.state={charged:0,refunded:0,finished:0,calls:0,timeout:false};
 await handleVoice(context()); await handleVoice(context());
 assert.equal(state.calls,1); assert.equal(state.charged,1); assert.equal(state.finished,1); assert.equal(state.refunded,0);
 console.log('Cache: second delivery avoids Gemini and charge (mock)');
} finally {await unlink(file).catch(()=>{});}
